#!/usr/bin/env node
/**
 * OALink - 把 Anthropic Messages API 转成 OpenAI Chat Completions API 的单文件代理。
 *
 *   Claude Code -> POST /v1/messages (Anthropic) -> OALink -> POST /chat/completions (OpenAI 兼容)
 *
 * 零第三方依赖，要求 Node.js 20+。
 */

import http from 'node:http';
import { once } from 'node:events';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const VERSION = '1.0.0';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// 错误类型
// ---------------------------------------------------------------------------

export class OalinkError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} type Anthropic error.type
   * @param {string} message 错误信息
   * @param {{ headers?: Record<string, string> }} [options]
   */
  constructor(status, type, message, options = {}) {
    super(message);
    this.name = 'OalinkError';
    this.status = status;
    this.type = type;
    this.headers = options.headers || {};
  }
}

export function toAnthropicErrorBody(type, message) {
  return { type: 'error', error: { type, message } };
}

function invalidRequest(message) {
  return new OalinkError(400, 'invalid_request_error', message);
}

function anthropicTypeForStatus(status) {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 401:
      return 'authentication_error';
    case 403:
      return 'permission_error';
    case 404:
      return 'not_found_error';
    case 413:
      return 'request_too_large';
    case 429:
      return 'rate_limit_error';
    case 529:
      return 'overloaded_error';
    default:
      return status >= 500 ? 'api_error' : 'invalid_request_error';
  }
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

function parseBooleanEnv(value, defaultValue, name) {
  if (value === undefined || value === null || String(value).trim() === '') return defaultValue;
  const v = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error(`${name} 必须是 true/false 或 1/0`);
}

function parseIntegerEnv(value, defaultValue, name, { min, max, allowZero = false }) {
  if (value === undefined || value === null || String(value).trim() === '') return defaultValue;
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`${name} 必须是整数`);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min || n > max || (!allowZero && n === 0)) {
    throw new Error(`${name} 必须在 ${min} 到 ${max} 之间${allowZero ? '' : '（不能为 0）'}`);
  }
  return n;
}

/**
 * 读取并校验环境变量配置。缺少 OPENAI_MODEL 会直接抛错，避免静默透传 Claude 模型名。
 */
export function loadConfig(env = process.env) {
  const rawBase = String(env.OPENAI_BASE_URL ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  let parsedBase;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    throw new Error(`OPENAI_BASE_URL 不是合法 URL: ${rawBase}`);
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new Error('OPENAI_BASE_URL 只支持 http/https');
  }

  const baseUrl = rawBase.replace(/\/+$/, '');
  const model = String(env.OPENAI_MODEL ?? '').trim();
  if (!model) throw new Error('缺少 OPENAI_MODEL（所有 Claude 模型都会统一覆盖成这个上游模型）');

  const maxTokensField = String(env.OALINK_MAX_TOKENS_FIELD ?? 'max_tokens').trim();
  if (maxTokensField !== 'max_tokens' && maxTokensField !== 'max_completion_tokens') {
    throw new Error('OALINK_MAX_TOKENS_FIELD 只能是 max_tokens 或 max_completion_tokens');
  }

  const sessionHeader = String(env.OALINK_SESSION_HEADER ?? '').trim();
  if (sessionHeader && !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(sessionHeader)) {
    throw new Error('OALINK_SESSION_HEADER 不是合法的 HTTP 头名称');
  }

  return {
    baseUrl,
    chatCompletionsUrl: baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`,
    apiKey: String(env.OPENAI_API_KEY ?? '').trim(),
    model,
    host: String(env.OALINK_HOST ?? '127.0.0.1').trim() || '127.0.0.1',
    port: parseIntegerEnv(env.OALINK_PORT, 8787, 'OALINK_PORT', {
      min: 0,
      max: 65535,
      allowZero: true,
    }),
    localApiKey: String(env.OALINK_API_KEY ?? '').trim(),
    maxTokensField,
    streamUsage: parseBooleanEnv(env.OALINK_STREAM_USAGE, true, 'OALINK_STREAM_USAGE'),
    sessionHeader,
    connectTimeoutMs: parseIntegerEnv(
      env.OALINK_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      'OALINK_CONNECT_TIMEOUT_MS',
      { min: 1000, max: 600_000 },
    ),
  };
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function randomId(prefix) {
  return `${prefix}${randomBytes(12).toString('hex')}`;
}

function truncate(text, max = 1000) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function finiteNonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 提取 OpenAI 响应里的文本。标准是字符串，也容忍部分兼容服务返回内容分片数组。
 */
export function extractOpenAIText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (typeof part === 'string') {
      out += part;
    } else if (isPlainObject(part)) {
      if (typeof part.text === 'string') out += part.text;
      else if (isPlainObject(part.text) && typeof part.text.value === 'string') out += part.text.value;
    }
  }
  return out;
}

/**
 * 从 OpenAI error 字段或任意错误对象里提取可读信息。
 */
export function extractErrorValue(error) {
  if (error === null || error === undefined) return '';
  if (typeof error === 'string') return error;
  if (isPlainObject(error)) {
    if (typeof error.message === 'string' && error.message) return error.message;
    if (typeof error.msg === 'string' && error.msg) return error.msg;
    if (typeof error.detail === 'string' && error.detail) return error.detail;
    if (error.error !== undefined && error.error !== error) return extractErrorValue(error.error);
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

/**
 * 本地估算 token 数：ASCII 约 4 字符/token，非 ASCII 按 1 字符/token 保守计算。
 * 只用于流式开头、上游不返回 usage 以及 /v1/messages/count_tokens 的兜底。
 */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

/**
 * 估算已经转换后的 OpenAI 请求的输入 token 数。图片按固定值粗估，避免把 base64 当文本计数。
 */
export function estimateInputTokens(openaiRequest) {
  let total = 2; // 对话模板基础开销
  const messages = Array.isArray(openaiRequest?.messages) ? openaiRequest.messages : [];
  for (const msg of messages) {
    total += 4;
    if (typeof msg.content === 'string') {
      total += estimateTextTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (isPlainObject(part) && part.type === 'text') total += estimateTextTokens(part.text || '');
        else if (isPlainObject(part) && part.type === 'image_url') total += 256;
      }
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        total += 8;
        total += estimateTextTokens(call?.function?.name || '');
        total += estimateTextTokens(call?.function?.arguments || '');
      }
    }
  }
  const tools = Array.isArray(openaiRequest?.tools) ? openaiRequest.tools : [];
  for (const tool of tools) {
    total += 8 + estimateTextTokens(JSON.stringify(tool));
  }
  return Math.max(1, Math.ceil(total));
}

function estimateOutputTokens(text, toolInputs = []) {
  let total = estimateTextTokens(text || '');
  for (const input of toolInputs) {
    total += 4 + estimateTextTokens(JSON.stringify(input));
  }
  return Math.max(0, Math.ceil(total));
}

// ---------------------------------------------------------------------------
// Anthropic -> OpenAI 请求转换
// ---------------------------------------------------------------------------

function convertSystem(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system
    .filter((block) => isPlainObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n\n');
}

function anthropicImageToOpenAI(block) {
  const src = block?.source;
  if (!isPlainObject(src)) return null;
  if (src.type === 'base64' && typeof src.data === 'string' && typeof src.media_type === 'string') {
    return {
      type: 'image_url',
      image_url: { url: `data:${src.media_type};base64,${src.data}` },
    };
  }
  if (src.type === 'url' && typeof src.url === 'string' && src.url) {
    return { type: 'image_url', image_url: { url: src.url } };
  }
  return null;
}

function extractToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (isPlainObject(block) && block.type === 'image') {
        parts.push('[image omitted: images inside tool_result are not supported]');
      } else if (isPlainObject(block)) {
        parts.push(`[${String(block.type || 'unknown')} omitted: unsupported content]`);
      }
    }
    return parts.join('\n');
  }
  if (isPlainObject(content)) return JSON.stringify(content);
  return String(content);
}

function mergeUserMessage(out, message) {
  const prev = out[out.length - 1];
  if (!prev || prev.role !== 'user') {
    out.push(message);
    return;
  }
  if (typeof prev.content === 'string' && typeof message.content === 'string') {
    prev.content = prev.content && message.content ? `${prev.content}\n\n${message.content}` : prev.content || message.content;
    return;
  }
  const toParts = (content) =>
    typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  prev.content = [...toParts(prev.content), ...toParts(message.content)];
}

function convertUserMessage(message, messageIndex, out, warn) {
  const toolMessages = [];
  /** @type {Array<{kind: 'text', text: string} | {kind: 'image', part: object}>} */
  const parts = [];

  if (typeof message.content === 'string') {
    if (message.content !== '') parts.push({ kind: 'text', text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (typeof block === 'string') {
        if (block !== '') parts.push({ kind: 'text', text: block });
        continue;
      }
      if (!isPlainObject(block)) continue;

      switch (block.type) {
        case 'text':
          if (typeof block.text === 'string' && block.text !== '') parts.push({ kind: 'text', text: block.text });
          break;
        case 'image': {
          const imagePart = anthropicImageToOpenAI(block);
          if (imagePart) {
            parts.push({ kind: 'image', part: imagePart });
          } else {
            warn(`messages[${messageIndex}] 包含无法识别的 image source，已替换为占位文本`);
            parts.push({ kind: 'text', text: '[image omitted: unsupported image source]' });
          }
          break;
        }
        case 'tool_result': {
          if (typeof block.tool_use_id !== 'string' || !block.tool_use_id) {
            throw invalidRequest(`messages[${messageIndex}] 中的 tool_result 缺少 tool_use_id`);
          }
          let content = extractToolResultContent(block.content);
          if (block.is_error === true) content = content ? `Error: ${content}` : 'Error';
          toolMessages.push({ role: 'tool', tool_call_id: block.tool_use_id, content });
          break;
        }
        case 'thinking':
        case 'redacted_thinking':
          // 历史里的 thinking block 对 OpenAI 上游没有意义，直接忽略。
          break;
        case 'document':
        case 'search_result':
          parts.push({ kind: 'text', text: `[${block.type} omitted: unsupported by OALink]` });
          break;
        default:
          parts.push({ kind: 'text', text: `[${String(block.type || 'unknown')} omitted: unsupported by OALink]` });
          break;
      }
    }
  } else {
    throw invalidRequest(`messages[${messageIndex}].content 必须是字符串或内容块数组`);
  }

  // OpenAI 要求 tool 消息紧跟带 tool_calls 的 assistant 消息，所以工具结果先于用户文本输出。
  for (const toolMessage of toolMessages) out.push(toolMessage);

  if (parts.length === 0) return;
  const hasImage = parts.some((part) => part.kind === 'image');
  let content;
  if (!hasImage) {
    content = parts.map((part) => part.text).filter((text) => text !== '').join('\n\n');
    if (content === '') return;
  } else {
    content = [];
    for (const part of parts) {
      if (part.kind === 'image') content.push(part.part);
      else if (part.text !== '') content.push({ type: 'text', text: part.text });
    }
    if (content.length === 0) return;
  }
  mergeUserMessage(out, { role: 'user', content });
}

function convertAssistantMessage(message, messageIndex, out, warn) {
  const textParts = [];
  const toolCalls = [];

  if (typeof message.content === 'string') {
    if (message.content !== '') textParts.push(message.content);
  } else if (Array.isArray(message.content)) {
    let generatedToolIndex = 0;
    for (const block of message.content) {
      if (typeof block === 'string') {
        if (block !== '') textParts.push(block);
        continue;
      }
      if (!isPlainObject(block)) continue;
      if (block.type === 'text') {
        if (typeof block.text === 'string' && block.text !== '') textParts.push(block.text);
      } else if (block.type === 'tool_use') {
        if (typeof block.name !== 'string' || !block.name) {
          throw invalidRequest(`messages[${messageIndex}] 中的 tool_use 缺少 name`);
        }
        if (block.input !== undefined && block.input !== null && !isPlainObject(block.input)) {
          throw invalidRequest(`messages[${messageIndex}] 中的 tool_use.input 必须是对象`);
        }
        const input = isPlainObject(block.input) ? block.input : {};
        toolCalls.push({
          id: typeof block.id === 'string' && block.id ? block.id : randomId(`toolu_missing_${generatedToolIndex++}_`),
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(input) },
        });
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        // 忽略
      } else if (isPlainObject(block)) {
        warn(`messages[${messageIndex}] 忽略了不支持的 assistant 内容块类型: ${String(block.type || 'unknown')}`);
      }
    }
  } else {
    throw invalidRequest(`messages[${messageIndex}].content 必须是字符串或内容块数组`);
  }

  const text = textParts.join('\n\n');
  if (text === '' && toolCalls.length === 0) return;
  const assistantMessage = { role: 'assistant', content: text };
  if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls;
  out.push(assistantMessage);
}

function convertInlineSystemMessage(message, messageIndex, out, warn) {
  let content;
  if (typeof message.content === 'string') {
    content = message.content;
  } else if (Array.isArray(message.content)) {
    const parts = [];
    for (const block of message.content) {
      if (typeof block === 'string') {
        if (block !== '') parts.push(block);
      } else if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
        if (block.text !== '') parts.push(block.text);
      } else if (isPlainObject(block) && (block.type === 'thinking' || block.type === 'redacted_thinking')) {
        // 忽略
      } else if (isPlainObject(block)) {
        warn(`messages[${messageIndex}] 的 system 消息包含不支持的块类型: ${String(block.type || 'unknown')}，已忽略`);
      }
    }
    content = parts.join('\n\n');
  } else {
    throw invalidRequest(`messages[${messageIndex}].content 必须是字符串或内容块数组`);
  }
  if (content !== '') out.push({ role: 'system', content });
}

function convertMessages(body, warn) {
  const out = [];
  const systemText = convertSystem(body.system);
  if (systemText !== '') out.push({ role: 'system', content: systemText });

  for (let i = 0; i < body.messages.length; i += 1) {
    const message = body.messages[i];
    if (!isPlainObject(message)) throw invalidRequest(`messages[${i}] 必须是对象`);
    if (message.role === 'user') convertUserMessage(message, i, out, warn);
    else if (message.role === 'assistant') convertAssistantMessage(message, i, out, warn);
    else if (message.role === 'system') convertInlineSystemMessage(message, i, out, warn);
    else throw invalidRequest(`messages[${i}].role 必须是 "user"、"assistant" 或 "system"`);
  }
  return out;
}

function convertTools(tools, warn) {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools)) throw invalidRequest('tools 必须是数组');
  const out = [];
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    if (!isPlainObject(tool)) throw invalidRequest(`tools[${i}] 必须是对象`);
    // Anthropic 内置工具（web_search、bash、text_editor 等）不是普通函数工具，跳过。
    if (tool.type !== undefined && tool.type !== 'custom') {
      warn(`忽略不支持的 Anthropic 内置工具: ${String(tool.type)}`);
      continue;
    }
    if (typeof tool.name !== 'string' || !tool.name) {
      throw invalidRequest(`tools[${i}] 缺少 name`);
    }
    const parameters = isPlainObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} };
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters,
      },
    });
  }
  return out;
}

function convertToolChoice(choice, warn) {
  if (choice === undefined || choice === null) return { toolChoice: undefined, parallel: undefined };
  if (typeof choice === 'string') {
    if (choice === 'auto' || choice === 'none' || choice === 'required') {
      return { toolChoice: choice, parallel: undefined };
    }
    warn(`忽略无法识别的 tool_choice: ${choice}`);
    return { toolChoice: undefined, parallel: undefined };
  }
  if (!isPlainObject(choice)) {
    warn('忽略格式不合法的 tool_choice');
    return { toolChoice: undefined, parallel: undefined };
  }
  const parallel = choice.disable_parallel_tool_use === true ? false : undefined;
  switch (choice.type) {
    case 'auto':
      return { toolChoice: 'auto', parallel };
    case 'any':
      return { toolChoice: 'required', parallel };
    case 'none':
      return { toolChoice: 'none', parallel };
    case 'tool':
      if (typeof choice.name !== 'string' || !choice.name) {
        throw invalidRequest('tool_choice.type 为 "tool" 时必须提供 name');
      }
      return { toolChoice: { type: 'function', function: { name: choice.name } }, parallel };
    default:
      warn(`忽略无法识别的 tool_choice.type: ${String(choice.type)}`);
      return { toolChoice: undefined, parallel };
  }
}

/**
 * 把 Anthropic Messages 请求转换为 OpenAI Chat Completions 请求。
 * @param {object} body Anthropic 请求体
 * @param {ReturnType<typeof loadConfig>} config
 * @param {{ requireMaxTokens?: boolean, warn?: (message: string) => void }} [options]
 */
export function translateAnthropicRequest(body, config, options = {}) {
  const { requireMaxTokens = true, warn = () => {} } = options;
  if (!isPlainObject(body)) throw invalidRequest('请求体必须是 JSON 对象');
  if (!Array.isArray(body.messages)) throw invalidRequest('messages 必须是数组');
  if (body.messages.length === 0) throw invalidRequest('messages 不能为空');

  const messages = convertMessages(body, warn);
  if (messages.length === 0) throw invalidRequest('messages 中没有可转换的内容');

  const openai = {
    model: config.model,
    messages,
    stream: body.stream === true,
  };

  if (requireMaxTokens) {
    if (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0) {
      throw invalidRequest('max_tokens 必须是正整数');
    }
    openai[config.maxTokensField] = body.max_tokens;
  } else if (Number.isInteger(body.max_tokens) && body.max_tokens > 0) {
    openai[config.maxTokensField] = body.max_tokens;
  }

  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) openai.temperature = body.temperature;
  if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) openai.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences)) {
    const stops = body.stop_sequences.filter((s) => typeof s === 'string' && s.length > 0);
    if (stops.length > 0) openai.stop = stops;
  }

  const tools = convertTools(body.tools, warn);
  if (tools.length > 0) {
    openai.tools = tools;
    const { toolChoice, parallel } = convertToolChoice(body.tool_choice, warn);
    if (toolChoice !== undefined) openai.tool_choice = toolChoice;
    if (parallel === false) openai.parallel_tool_calls = false;
  }

  if (isPlainObject(body.metadata) && typeof body.metadata.user_id === 'string' && body.metadata.user_id) {
    openai.user = body.metadata.user_id;
  }

  if (openai.stream && config.streamUsage) openai.stream_options = { include_usage: true };

  return openai;
}

// ---------------------------------------------------------------------------
// OpenAI -> Anthropic 响应转换
// ---------------------------------------------------------------------------

/**
 * 解析工具参数。只接受 JSON 对象；空串、非法 JSON、数组等回退为 {} 并记录警告。
 */
export function parseToolArguments(value, warn = () => {}, context = '') {
  if (value === null || value === undefined) return {};
  if (isPlainObject(value)) return value;
  if (typeof value !== 'string') {
    warn(`工具${context ? ` ${context} ` : ''}的 arguments 不是字符串或对象，已回退为 {}`);
    return {};
  }
  const text = value.trim();
  if (text === '') return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    warn(`工具${context ? ` ${context} ` : ''}的 arguments 不是合法 JSON，已回退为 {}`);
    return {};
  }
  if (!isPlainObject(parsed)) {
    warn(`工具${context ? ` ${context} ` : ''}的 arguments 不是 JSON 对象，已回退为 {}`);
    return {};
  }
  return parsed;
}

/**
 * OpenAI finish_reason -> Anthropic stop_reason。出现工具调用时无条件使用 tool_use。
 */
export function mapStopReason(finishReason, hasToolUse) {
  if (hasToolUse) return 'tool_use';
  switch (finishReason) {
    case 'length':
    case 'max_tokens':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

function resolveUsage(rawUsage, fallbackInput, fallbackOutput) {
  const usage = isPlainObject(rawUsage) ? rawUsage : {};
  const input = finiteNonNegativeInt(usage.prompt_tokens) ?? finiteNonNegativeInt(usage.input_tokens) ?? fallbackInput;
  const output =
    finiteNonNegativeInt(usage.completion_tokens) ?? finiteNonNegativeInt(usage.output_tokens) ?? fallbackOutput;
  return { input_tokens: Math.max(0, input), output_tokens: Math.max(0, output) };
}

function collectRawToolCalls(message) {
  const calls = [];
  if (Array.isArray(message.tool_calls)) calls.push(...message.tool_calls);
  if (isPlainObject(message.function_call)) calls.push({ id: null, function: message.function_call });
  return calls;
}

/**
 * 把 OpenAI Chat Completions 的非流式响应转换成 Anthropic Message。
 * @param {object} upstream OpenAI 响应 JSON
 * @param {string} requestedModel 返回给 Anthropic 客户端的模型名
 * @param {{ estimatedInputTokens?: number, warn?: (message: string) => void }} [options]
 */
export function translateOpenAIResponse(upstream, requestedModel, options = {}) {
  const { estimatedInputTokens = 0, warn = () => {} } = options;
  if (!isPlainObject(upstream)) throw new OalinkError(502, 'api_error', '上游返回了无效的响应');
  const choices = Array.isArray(upstream.choices) ? upstream.choices : [];
  if (choices.length === 0) throw new OalinkError(502, 'api_error', '上游响应缺少 choices');

  const choice = choices.find((item) => isPlainObject(item) && item.index === 0) || choices[0] || {};
  const message = isPlainObject(choice.message) ? choice.message : {};

  const blocks = [];
  const toolInputs = [];
  let text = extractOpenAIText(message.content);
  if (text === '' && typeof message.refusal === 'string' && message.refusal !== '') text = message.refusal;
  if (text !== '') blocks.push({ type: 'text', text });

  for (const rawCall of collectRawToolCalls(message)) {
    if (!isPlainObject(rawCall)) continue;
    const fn = isPlainObject(rawCall.function) ? rawCall.function : {};
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (!name) {
      warn('忽略了上游缺少函数名的工具调用');
      continue;
    }
    const input = parseToolArguments(fn.arguments, warn, name);
    toolInputs.push(input);
    blocks.push({
      type: 'tool_use',
      id: typeof rawCall.id === 'string' && rawCall.id ? rawCall.id : randomId('toolu_'),
      name,
      input,
    });
  }

  const hasToolUse = toolInputs.length > 0;
  const usage = resolveUsage(
    upstream.usage,
    estimatedInputTokens,
    estimateOutputTokens(text, toolInputs),
  );

  return {
    id: randomId('msg_'),
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content: blocks,
    stop_reason: mapStopReason(choice.finish_reason, hasToolUse),
    stop_sequence: null,
    usage,
  };
}

// ---------------------------------------------------------------------------
// SSE 解析与 Anthropic 流式状态机
// ---------------------------------------------------------------------------

/**
 * 解析 SSE 字节流。容忍 CRLF、注释、多行 data、缺少末尾空行和缺少 [DONE]。
 * @param {ReadableStream<Uint8Array>} body
 * @returns {AsyncGenerator<{ event: string | undefined, data: string }>}
 */
export async function* parseSSE(body) {
  if (!body || typeof body.getReader !== 'function') {
    throw new TypeError('parseSSE 需要一个 ReadableStream');
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName;
  let dataLines = [];

  const dispatch = () => {
    const event = dataLines.length > 0 ? { event: eventName, data: dataLines.join('\n') } : null;
    eventName = undefined;
    dataLines = [];
    return event;
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    let field;
    let value;
    if (colon === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    }
    if (field === 'data') dataLines.push(value);
    else if (field === 'event') eventName = value;
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const event = processLine(line);
        if (event) yield event;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const event = processLine(buffer);
      buffer = '';
      if (event) yield event;
    }
    const lastEvent = dispatch();
    if (lastEvent) yield lastEvent;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // 上游可能已经关闭，忽略。
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

/**
 * 遍历上游 OpenAI SSE 里的 JSON chunk，遇到 [DONE] 或 EOF 结束。
 */
export async function* iterateOpenAIChunks(body, options = {}) {
  const { onWarning = () => {} } = options;
  let sawChunk = false;
  for await (const event of parseSSE(body)) {
    const raw = event.data.trim();
    if (!raw) continue;
    if (raw === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(raw);
    } catch {
      if (!sawChunk) throw new OalinkError(502, 'api_error', '上游返回的 SSE 数据不是合法 JSON');
      onWarning('忽略了上游无法解析的 SSE 数据');
      continue;
    }
    if (!isPlainObject(chunk)) {
      if (!sawChunk) throw new OalinkError(502, 'api_error', '上游返回的 SSE 数据不是 JSON 对象');
      onWarning('忽略了上游不是对象的 SSE 数据');
      continue;
    }
    sawChunk = true;
    yield chunk;
  }
}

/**
 * 把一个 Anthropic 事件格式化为 SSE 帧。
 */
export function formatSSE(event) {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

function isJsonObjectText(text) {
  try {
    return isPlainObject(JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * 追加工具参数分片。标准协议是增量拼接；这里同时容忍部分兼容服务每个 chunk 都发送
 * 完整或逐步增长的参数快照（重复、前缀扩展、整体替换）。
 */
function appendArgumentFragment(existing, fragment) {
  if (fragment === '') return existing;
  if (existing === '') return fragment;
  if (fragment === existing) return existing;
  if (fragment.startsWith(existing)) return fragment;
  if (isJsonObjectText(existing) && isJsonObjectText(fragment)) return fragment;
  return existing + fragment;
}

/**
 * 流式转换状态机。
 *
 * 文本增量实时输出；工具调用按 OpenAI 的 index 缓冲到流末尾，再依次发出完整的 tool_use block。
 * 这样能处理 name/arguments 被拆到多个 chunk、并行工具调用交错、name 重复出现等兼容性问题。
 */
export class StreamTranslator {
  /**
   * @param {{ model: string, estimatedInputTokens?: number, warn?: (message: string) => void }} options
   */
  constructor(options) {
    const { model, estimatedInputTokens = 0, warn = () => {} } = options;
    this.model = model;
    this.estimatedInputTokens = estimatedInputTokens;
    this.warn = warn;
    this.messageId = randomId('msg_');
    this.started = false;
    this.finished = false;
    this.nextIndex = 0;
    this.textIndex = null;
    this.outputText = '';
    /** @type {Map<number, { id: string | null, name: string, arguments: string, argsObject: any }>} */
    this.toolCalls = new Map();
    this.finishReason = null;
    this.rawUsage = null;
    this.finalUsage = null;
    this.finalStopReason = null;
  }

  startEvents() {
    if (this.started) return [];
    this.started = true;
    return [
      {
        event: 'message_start',
        data: {
          type: 'message_start',
          message: {
            id: this.messageId,
            type: 'message',
            role: 'assistant',
            model: this.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: this.estimatedInputTokens, output_tokens: 0 },
          },
        },
      },
    ];
  }

  _onText(text) {
    const events = [];
    if (this.textIndex === null) {
      this.textIndex = this.nextIndex;
      this.nextIndex += 1;
      events.push({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index: this.textIndex,
          content_block: { type: 'text', text: '' },
        },
      });
    }
    events.push({
      event: 'content_block_delta',
      data: {
        type: 'content_block_delta',
        index: this.textIndex,
        delta: { type: 'text_delta', text },
      },
    });
    this.outputText += text;
    return events;
  }

  _onToolCall(rawCall, position) {
    if (!isPlainObject(rawCall)) return;
    const rawIndex = rawCall.index;
    const index = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : position;
    let entry = this.toolCalls.get(index);
    if (!entry) {
      entry = { id: null, name: '', arguments: '', argsObject: undefined };
      this.toolCalls.set(index, entry);
    }
    if (typeof rawCall.id === 'string' && rawCall.id && !entry.id) entry.id = rawCall.id;

    const fn = isPlainObject(rawCall.function) ? rawCall.function : rawCall;
    if (typeof fn.name === 'string' && fn.name) {
      if (!entry.name) entry.name = fn.name;
      else if (entry.name !== fn.name && !entry.name.endsWith(fn.name)) entry.name += fn.name;
    }
    if (fn.arguments !== undefined && fn.arguments !== null) {
      if (typeof fn.arguments === 'string') {
        entry.arguments = appendArgumentFragment(entry.arguments, fn.arguments);
      } else {
        entry.argsObject = fn.arguments;
      }
    }
  }

  /**
   * 处理一个上游 chunk，返回需要写出的 Anthropic 事件数组。
   */
  processChunk(chunk) {
    if (!isPlainObject(chunk)) return [];
    if (chunk.error) {
      throw new OalinkError(502, 'api_error', `上游流式错误: ${truncate(extractErrorValue(chunk.error) || 'unknown error')}`);
    }
    if (isPlainObject(chunk.usage)) this.rawUsage = chunk.usage;

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    if (choices.length === 0) return [];
    const choice = choices.find((item) => isPlainObject(item) && item.index === 0) || choices[0] || {};
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      this.finishReason = choice.finish_reason;
    }

    const delta = isPlainObject(choice.delta) ? choice.delta : isPlainObject(choice.message) ? choice.message : null;
    if (!delta) return [];

    const events = [];
    const text = extractOpenAIText(delta.content);
    if (text !== '') {
      events.push(...this._onText(text));
    } else if (typeof delta.refusal === 'string' && delta.refusal !== '') {
      events.push(...this._onText(delta.refusal));
    }

    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((call, position) => this._onToolCall(call, position));
    }
    if (isPlainObject(delta.function_call)) {
      this._onToolCall({ index: 0, function: delta.function_call }, 0);
    }
    return events;
  }

  /**
   * 上游结束：关闭文本块、输出缓冲的工具块、message_delta 和 message_stop。
   */
  finishEvents() {
    if (this.finished) return [];
    this.finished = true;
    const events = [];

    if (this.textIndex !== null) {
      events.push({
        event: 'content_block_stop',
        data: { type: 'content_block_stop', index: this.textIndex },
      });
    }

    const orderedTools = [...this.toolCalls.entries()].sort((a, b) => a[0] - b[0]);
    const toolInputsForEstimate = [];
    let hasToolUse = false;
    for (const [, entry] of orderedTools) {
      if (!entry.name) {
        this.warn('忽略了上游缺少函数名的工具调用');
        continue;
      }
      const rawArguments = entry.argsObject !== undefined ? entry.argsObject : entry.arguments;
      const input = parseToolArguments(rawArguments, this.warn, entry.name);
      const index = this.nextIndex;
      this.nextIndex += 1;
      const id = entry.id || randomId('toolu_');
      events.push({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id, name: entry.name, input: {} },
        },
      });
      const serialized = JSON.stringify(input);
      if (serialized !== '{}') {
        events.push({
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: serialized },
          },
        });
      }
      events.push({
        event: 'content_block_stop',
        data: { type: 'content_block_stop', index },
      });
      hasToolUse = true;
      toolInputsForEstimate.push(input);
    }

    const usage = resolveUsage(
      this.rawUsage,
      this.estimatedInputTokens,
      estimateOutputTokens(this.outputText, toolInputsForEstimate),
    );
    const stopReason = mapStopReason(this.finishReason, hasToolUse);
    this.finalUsage = usage;
    this.finalStopReason = stopReason;
    events.push({
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason,
          stop_sequence: null,
        },
        usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens },
      },
    });
    events.push({ event: 'message_stop', data: { type: 'message_stop' } });
    return events;
  }
}

/**
 * 把完整的 Anthropic Message 合成为一条合法的 Anthropic SSE 事件序列。
 * 用于上游忽略 stream:true 而直接返回 JSON 的兼容场景。
 */
export function streamEventsFromMessage(message) {
  const events = [];
  const inputTokens = finiteNonNegativeInt(message?.usage?.input_tokens) ?? 0;
  const outputTokens = finiteNonNegativeInt(message?.usage?.output_tokens) ?? 0;
  events.push({
    event: 'message_start',
    data: {
      type: 'message_start',
      message: {
        id: message.id,
        type: 'message',
        role: 'assistant',
        model: message.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    },
  });

  let index = 0;
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isPlainObject(block)) continue;
    if (block.type === 'text') {
      events.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      });
      if (typeof block.text === 'string' && block.text !== '') {
        events.push({
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } },
        });
      }
      events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
      index += 1;
    } else if (block.type === 'tool_use') {
      events.push({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        },
      });
      const input = isPlainObject(block.input) ? block.input : {};
      const serialized = JSON.stringify(input);
      if (serialized !== '{}') {
        events.push({
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: serialized },
          },
        });
      }
      events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
      index += 1;
    }
  }

  events.push({
    event: 'message_delta',
    data: {
      type: 'message_delta',
      delta: { stop_reason: message.stop_reason || 'end_turn', stop_sequence: message.stop_sequence ?? null },
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    },
  });
  events.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return events;
}

// ---------------------------------------------------------------------------
// 上游请求
// ---------------------------------------------------------------------------

function buildUpstreamHeaders(config, payload, sessionId) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: payload.stream === true ? 'text/event-stream' : 'application/json',
    'User-Agent': `OALink/${VERSION}`,
  };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  if (config.sessionHeader && sessionId) headers[config.sessionHeader] = sessionId;
  return headers;
}

async function fetchUpstreamOnce(config, payload, clientSignal, sessionId) {
  const controller = new AbortController();
  if (clientSignal) {
    if (clientSignal.aborted) controller.abort(clientSignal.reason);
    else clientSignal.addEventListener('abort', () => controller.abort(clientSignal.reason), { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('upstream response headers timeout'));
  }, config.connectTimeoutMs);
  timer.unref?.();

  try {
    return await fetch(config.chatCompletionsUrl, {
      method: 'POST',
      headers: buildUpstreamHeaders(config, payload, sessionId),
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    if (clientSignal?.aborted) throw error;
    if (timedOut) {
      throw new OalinkError(504, 'api_error', `上游在 ${config.connectTimeoutMs}ms 内没有返回响应头`);
    }
    const reason = error?.cause?.message || error?.message || String(error);
    throw new OalinkError(502, 'api_error', `无法连接上游: ${truncate(reason, 500)}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 请求上游。若流式请求因 stream_options 被 400/422 拒绝，去掉该字段重试一次。
 */
async function requestUpstream(config, openaiRequest, clientSignal, options = {}) {
  const { onStreamOptionsFallback, sessionId } = options;
  const hasStreamOptions =
    openaiRequest.stream === true && Object.prototype.hasOwnProperty.call(openaiRequest, 'stream_options');

  const first = await fetchUpstreamOnce(config, openaiRequest, clientSignal, sessionId);
  if (!hasStreamOptions || (first.status !== 400 && first.status !== 422)) {
    return { response: first, requestBody: openaiRequest };
  }

  await first.text().catch(() => {});
  const retryBody = { ...openaiRequest };
  delete retryBody.stream_options;
  onStreamOptionsFallback?.();
  const second = await fetchUpstreamOnce(config, retryBody, clientSignal, sessionId);
  return { response: second, requestBody: retryBody };
}

async function upstreamResponseError(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    // 无法读取正文时只保留状态码。
  }
  const parsed = safeParseJson(text);
  const detail = truncate(extractErrorValue(parsed) || text.trim() || response.statusText || 'unknown error', 1000);
  const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
  const error = new OalinkError(status, anthropicTypeForStatus(status), `上游 ${response.status}: ${detail}`);
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) error.headers['retry-after'] = retryAfter;
  return error;
}

function upstreamPayloadError(payload) {
  const detail = truncate(extractErrorValue(payload?.error) || 'unknown upstream error', 1000);
  return new OalinkError(502, 'api_error', `上游返回错误: ${detail}`);
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------

function writeJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    ...extraHeaders,
  });
  res.end(body);
}

function sendErrorResponse(res, error) {
  const headers = { ...(error.headers || {}) };
  if (error.status === 413) headers.Connection = 'close';
  writeJson(res, error.status, toAnthropicErrorBody(error.type, error.message), headers);
}

function beginSSE(res) {
  if (res.headersSent) return;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
}

async function writeSSE(res, event, signal) {
  if (res.destroyed || res.writableEnded) throw new Error('response is closed');
  const ok = res.write(formatSSE(event));
  if (!ok) await once(res, 'drain', { signal });
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      throw new OalinkError(413, 'request_too_large', `请求体超过 ${limit} 字节限制`);
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
  if (text.trim() === '') throw invalidRequest('请求体不能为空');
  const data = safeParseJson(text);
  if (data === undefined) throw invalidRequest('请求体不是合法的 JSON');
  if (!isPlainObject(data)) throw invalidRequest('请求体必须是 JSON 对象');
  return data;
}

function safeEqualString(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isAuthorized(req, config) {
  if (!config.localApiKey) return true;
  const readHeader = (name) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const apiKey = readHeader('x-api-key');
  if (typeof apiKey === 'string' && safeEqualString(apiKey, config.localApiKey)) return true;
  const authorization = readHeader('authorization');
  if (typeof authorization === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match && safeEqualString(match[1], config.localApiKey)) return true;
  }
  return false;
}

function firstHeaderValue(req, name) {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sanitizeSessionId(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 200);
}

/**
 * 为需要会话粘性的上游（如 OpenCode Go）生成稳定的会话 ID。
 * 优先使用客户端透传的会话头，其次使用 Claude Code 的 metadata.user_id.session_id。
 */
function resolveUpstreamSessionId(req, body) {
  for (const name of ['x-opencode-session', 'x-claude-code-session-id', 'x-session-id']) {
    const value = firstHeaderValue(req, name);
    if (typeof value === 'string' && value.trim()) {
      const sessionId = sanitizeSessionId(value);
      if (sessionId) return sessionId;
    }
  }
  const userId = body?.metadata?.user_id;
  if (typeof userId === 'string' && userId.trim()) {
    const text = userId.trim();
    if (text.startsWith('{')) {
      const parsed = safeParseJson(text);
      if (isPlainObject(parsed) && typeof parsed.session_id === 'string') {
        const sessionId = sanitizeSessionId(parsed.session_id);
        if (sessionId) return sessionId;
      }
    }
    // 非 JSON 的 user_id 可能包含用户标识，哈希后再发送，避免把原始标识带给上游。
    return `oalink-${createHash('sha256').update(text).digest('hex').slice(0, 32)}`;
  }
  return randomId('oalink-');
}

function normalizePath(pathname) {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

function requestedModelFrom(body, config) {
  return typeof body.model === 'string' && body.model.trim() ? body.model.trim() : config.model;
}

async function readUpstreamText(response, clientSignal) {
  try {
    return await response.text();
  } catch (error) {
    if (clientSignal?.aborted) throw error;
    const reason = error?.cause?.message || error?.message || String(error);
    throw new OalinkError(502, 'api_error', `读取上游响应失败: ${truncate(reason, 500)}`);
  }
}

async function handleNonStreaming(res, config, openaiRequest, meta) {
  const { requestedModel, estimatedInputTokens, clientSignal, logger, started, sessionId } = meta;
  const warn = (message) => logger.warn(`[oalink] ${message}`);
  const { response } = await requestUpstream(config, openaiRequest, clientSignal, {
    sessionId,
    onStreamOptionsFallback: () => logger.warn('[oalink] 上游拒绝 stream_options，本次无用法统计'),
  });
  if (!response.ok) throw await upstreamResponseError(response);

  const text = await readUpstreamText(response, clientSignal);
  const payload = safeParseJson(text);
  if (!isPlainObject(payload)) {
    throw new OalinkError(502, 'api_error', '上游返回的不是合法 JSON');
  }
  if (payload.error && !Array.isArray(payload.choices)) throw upstreamPayloadError(payload);

  const message = translateOpenAIResponse(payload, requestedModel, { estimatedInputTokens, warn });
  writeJson(res, 200, message);
  logger.info(
    `[oalink] 200 json ${requestedModel} -> ${config.model} in=${message.usage.input_tokens} out=${message.usage.output_tokens} stop=${message.stop_reason} ${Date.now() - started}ms`,
  );
}

async function cancelUpstreamBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // already consumed / closed
  }
}

async function handleStreaming(res, config, openaiRequest, meta) {
  const { requestedModel, estimatedInputTokens, clientSignal, logger, started, sessionId } = meta;
  const warn = (message) => logger.warn(`[oalink] ${message}`);
  const { response } = await requestUpstream(config, openaiRequest, clientSignal, {
    sessionId,
    onStreamOptionsFallback: () => logger.warn('[oalink] 上游拒绝 stream_options，已去掉该字段重试'),
  });
  if (!response.ok) throw await upstreamResponseError(response);

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();

  // 兼容：上游忽略 stream:true，直接返回完整 JSON。把它合成为 Anthropic SSE。
  if (!contentType.includes('text/event-stream')) {
    const text = await readUpstreamText(response, clientSignal);
    const payload = safeParseJson(text);
    if (!isPlainObject(payload)) {
      throw new OalinkError(502, 'api_error', '上游既没有返回 SSE 流，也没有返回合法 JSON');
    }
    if (payload.error && !Array.isArray(payload.choices)) throw upstreamPayloadError(payload);
    const message = translateOpenAIResponse(payload, requestedModel, { estimatedInputTokens, warn });
    beginSSE(res);
    try {
      for (const event of streamEventsFromMessage(message)) await writeSSE(res, event, clientSignal);
      res.end();
      logger.info(
        `[oalink] 200 stream(json-fallback) ${requestedModel} -> ${config.model} in=${message.usage.input_tokens} out=${message.usage.output_tokens} stop=${message.stop_reason} ${Date.now() - started}ms`,
      );
    } catch (error) {
      logger.info(`[oalink] 客户端在流式响应期间断开 ${requestedModel} (${Date.now() - started}ms)`);
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    return;
  }

  if (!response.body) throw new OalinkError(502, 'api_error', '上游流式响应没有正文');

  beginSSE(res);
  const translator = new StreamTranslator({ model: requestedModel, estimatedInputTokens, warn });

  try {
    for (const event of translator.startEvents()) await writeSSE(res, event, clientSignal);
    for await (const chunk of iterateOpenAIChunks(response.body, { onWarning: warn })) {
      for (const event of translator.processChunk(chunk)) await writeSSE(res, event, clientSignal);
    }
    for (const event of translator.finishEvents()) await writeSSE(res, event, clientSignal);
    res.end();
    const usage = translator.finalUsage || { input_tokens: estimatedInputTokens, output_tokens: 0 };
    logger.info(
      `[oalink] 200 stream ${requestedModel} -> ${config.model} in=${usage.input_tokens} out=${usage.output_tokens} stop=${translator.finalStopReason || 'unknown'} ${Date.now() - started}ms`,
    );
  } catch (error) {
    if (clientSignal.aborted || res.destroyed) {
      logger.info(`[oalink] 客户端取消流式请求 ${requestedModel} (${Date.now() - started}ms)`);
      await cancelUpstreamBody(response);
      return;
    }

    let clientError;
    if (error instanceof OalinkError) {
      clientError = error;
      logger.warn(`[oalink] 流式错误 ${requestedModel} -> ${config.model}: ${error.message}`);
    } else {
      clientError = new OalinkError(502, 'api_error', `上游流中断: ${truncate(error?.message || String(error), 500)}`);
      logger.warn(`[oalink] 流式读取失败 ${requestedModel} -> ${config.model}: ${error?.message || error}`);
    }
    await cancelUpstreamBody(response);

    if (!res.writableEnded && !res.destroyed) {
      try {
        await writeSSE(
          res,
          { event: 'error', data: toAnthropicErrorBody(clientError.type, clientError.message) },
          clientSignal,
        );
      } catch {
        // 连接可能已经断开。
      }
      if (!res.writableEnded) res.end();
    }
  }
}

async function handleMessages(req, res, config, clientSignal, logger, started) {
  const body = await readJsonBody(req);
  const requestedModel = requestedModelFrom(body, config);
  const warn = (message) => logger.warn(`[oalink] ${message}`);
  const openaiRequest = translateAnthropicRequest(body, config, { warn });
  const estimatedInputTokens = estimateInputTokens(openaiRequest);
  const sessionId = resolveUpstreamSessionId(req, body);
  const meta = { requestedModel, estimatedInputTokens, clientSignal, logger, started, sessionId };
  if (openaiRequest.stream) await handleStreaming(res, config, openaiRequest, meta);
  else await handleNonStreaming(res, config, openaiRequest, meta);
}

async function handleCountTokens(req, res, config, logger, started) {
  const body = await readJsonBody(req);
  const warn = (message) => logger.warn(`[oalink] ${message}`);
  // count_tokens 请求通常没有 max_tokens，也不应该发往上游。
  const openaiRequest = translateAnthropicRequest(body, config, { requireMaxTokens: false, warn });
  const inputTokens = estimateInputTokens(openaiRequest);
  writeJson(res, 200, { input_tokens: inputTokens });
  logger.info(`[oalink] 200 count_tokens ≈${inputTokens} ${Date.now() - started}ms`);
}

async function handleHttp(req, res, config, logger, started) {
  const url = new URL(req.url || '/', 'http://localhost');
  const path = normalizePath(url.pathname);

  if (path === '/healthz') {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      throw new OalinkError(405, 'invalid_request_error', 'Method Not Allowed');
    }
    writeJson(res, 200, { status: 'ok' });
    return;
  }

  if (path !== '/v1/messages' && path !== '/v1/messages/count_tokens') {
    throw new OalinkError(404, 'not_found_error', `未知路径: ${path}`);
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new OalinkError(405, 'invalid_request_error', 'Method Not Allowed');
  }
  if (!isAuthorized(req, config)) {
    throw new OalinkError(401, 'authentication_error', 'OALINK_API_KEY 缺失或不正确');
  }

  const clientAbort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) clientAbort.abort(new Error('client disconnected'));
  });

  if (path === '/v1/messages') await handleMessages(req, res, config, clientAbort.signal, logger, started);
  else await handleCountTokens(req, res, config, logger, started);
}

/**
 * 创建 HTTP 服务。测试可以传入 silent logger 并通过 port 0 启动。
 * @param {ReturnType<typeof loadConfig>} config
 * @param {{ logger?: { info: Function, warn: Function, error: Function } }} [options]
 */
export function createOalinkServer(config, options = {}) {
  const logger = options.logger || console;
  return http.createServer((req, res) => {
    const started = Date.now();
    let path = req.url || '/';
    try {
      path = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      // 保留原始 URL 用于日志
    }

    handleHttp(req, res, config, logger, started).catch((error) => {
      if (res.destroyed || error?.name === 'AbortError' || error?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
        logger.info(`[oalink] 客户端已断开 ${req.method} ${path} (${Date.now() - started}ms)`);
        return;
      }

      let clientError;
      if (error instanceof OalinkError) {
        clientError = error;
      } else {
        logger.error(`[oalink] 未预期错误 ${req.method} ${path}:`, error);
        clientError = new OalinkError(500, 'api_error', 'OALink 内部错误');
      }

      if (!res.headersSent && !res.writableEnded) sendErrorResponse(res, clientError);
      else if (!res.writableEnded) res.end();

      const logLine = `[oalink] ${clientError.status} ${req.method} ${path}: ${clientError.message} (${Date.now() - started}ms)`;
      if (clientError.status >= 500) logger.error(logLine);
      else logger.warn(logLine);
    });
  });
}

// ---------------------------------------------------------------------------
// 启动入口
// ---------------------------------------------------------------------------

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entry = pathToFileURL(process.argv[1]).href;
    const self = import.meta.url;
    return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
  } catch {
    return false;
  }
}

export function main() {
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
    console.error(`[oalink] 需要 Node.js 20+，当前版本是 ${process.versions.node}`);
    process.exitCode = 1;
    return;
  }

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    console.error(`[oalink] 配置错误: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const server = createOalinkServer(config);
  server.on('error', (error) => {
    console.error(`[oalink] 服务启动失败: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : config.port;
    const shownHost = config.host.includes(':') ? `[${config.host}]` : config.host;
    console.log(`[oalink] v${VERSION} 已启动: http://${shownHost}:${port}`);
    console.log(`[oalink] 上游: ${config.chatCompletionsUrl}  模型: ${config.model}`);
    if (!config.localApiKey && config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1') {
      console.warn('[oalink] 警告: 服务监听在非回环地址且未设置 OALINK_API_KEY');
    }
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[oalink] 收到 ${signal}，正在关闭...`);
    server.close(() => process.exit(0));
    server.closeIdleConnections?.();
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 5000);
    forceTimer.unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (isMainModule()) {
  main();
}
