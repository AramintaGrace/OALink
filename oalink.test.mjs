import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';

import {
  OalinkError,
  StreamTranslator,
  createOalinkServer,
  estimateInputTokens,
  estimateTextTokens,
  extractOpenAIText,
  formatSSE,
  iterateOpenAIChunks,
  loadConfig,
  mapStopReason,
  parseSSE,
  parseToolArguments,
  streamEventsFromMessage,
  toAnthropicErrorBody,
  translateAnthropicRequest,
  translateOpenAIResponse,
} from './oalink.mjs';

const silentLogger = { info() {}, warn() {}, error() {} };

function makeConfig(env = {}) {
  return loadConfig({
    OPENAI_MODEL: 'up-model',
    OPENAI_BASE_URL: 'https://example.test/v1',
    ...env,
  });
}

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

function byteStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

function splitBytes(text, size) {
  const bytes = new TextEncoder().encode(text);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
  return chunks;
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function startMock(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    const info = {
      index: requests.length,
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
      rawBody,
    };
    requests.push(info);
    try {
      await handler({ req, res, info, body });
    } catch (error) {
      console.error('mock handler failed:', error);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      if (!res.writableEnded) res.end('mock error');
    }
  });
  const url = await listen(server);
  return {
    server,
    url,
    baseUrl: `${url}/v1`,
    requests,
    close: () => closeServer(server),
  };
}

async function startProxy(env = {}, logger = silentLogger) {
  const config = loadConfig({
    OPENAI_MODEL: 'up-model',
    OPENAI_BASE_URL: 'https://example.test/v1',
    ...env,
  });
  const server = createOalinkServer(config, { logger });
  const url = await listen(server);
  return { url, config, server, close: () => closeServer(server) };
}

function postMessages(baseUrl, body, headers = {}) {
  return fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function readAnthropicSSE(response) {
  const events = [];
  for await (const event of parseSSE(response.body)) {
    events.push({ event: event.event, data: JSON.parse(event.data) });
  }
  return events;
}

function sseFrame(value) {
  return `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`;
}

/**
 * 测试用 Anthropic SSE 消费者：校验事件顺序并重建最终消息。
 */
function reconstructAnthropicStream(events) {
  let message = null;
  let messageDelta = null;
  let errorEvent = null;
  let sawStop = false;
  const blocks = new Map();

  for (let i = 0; i < events.length; i += 1) {
    const { event, data } = events[i];
    if (event === 'error') {
      errorEvent = data;
      assert.equal(i, events.length - 1, 'error 事件必须是最后一个事件');
      continue;
    }
    if (event === 'message_start') {
      assert.equal(i, 0, 'message_start 必须是第一个事件');
      assert.equal(message, null, '只能有一个 message_start');
      assert.equal(data.type, event);
      assert.equal(data.message.type, 'message');
      assert.equal(data.message.role, 'assistant');
      message = {
        ...data.message,
        content: [],
        usage: { ...(data.message.usage || {}) },
        stop_reason: null,
        stop_sequence: null,
      };
      continue;
    }
    assert.ok(message, 'message_start 必须是第一个事件');
    assert.equal(data.type, event);
    switch (event) {
      case 'content_block_start': {
        assert.ok(!blocks.has(data.index), `重复的 content block index: ${data.index}`);
        const cb = data.content_block;
        assert.equal(cb.type === 'text' || cb.type === 'tool_use', true);
        blocks.set(data.index, {
          type: cb.type,
          text: cb.type === 'text' ? cb.text ?? '' : undefined,
          id: cb.type === 'tool_use' ? cb.id : undefined,
          name: cb.type === 'tool_use' ? cb.name : undefined,
          startedInput: cb.type === 'tool_use' ? cb.input : undefined,
          json: '',
          closed: false,
        });
        break;
      }
      case 'content_block_delta': {
        const block = blocks.get(data.index);
        assert.ok(block, `delta 指向未知 block: ${data.index}`);
        assert.equal(block.closed, false);
        if (data.delta.type === 'text_delta') {
          assert.equal(block.type, 'text');
          block.text += data.delta.text;
        } else if (data.delta.type === 'input_json_delta') {
          assert.equal(block.type, 'tool_use');
          block.json += data.delta.partial_json;
        } else {
          assert.fail(`未知 delta 类型: ${data.delta.type}`);
        }
        break;
      }
      case 'content_block_stop': {
        const block = blocks.get(data.index);
        assert.ok(block, `stop 指向未知 block: ${data.index}`);
        assert.equal(block.closed, false);
        block.closed = true;
        break;
      }
      case 'message_delta': {
        assert.ok(data.delta && typeof data.delta.stop_reason === 'string');
        messageDelta = data;
        message.stop_reason = data.delta.stop_reason;
        message.stop_sequence = data.delta.stop_sequence ?? null;
        Object.assign(message.usage, data.usage || {});
        break;
      }
      case 'message_stop': {
        assert.equal(data.type, 'message_stop');
        sawStop = true;
        break;
      }
      default:
        assert.fail(`未知 Anthropic 事件: ${event}`);
    }
  }

  if (message) {
    message.content = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, block]) => {
        if (!errorEvent) assert.equal(block.closed, true, `block ${index} 缺少 content_block_stop`);
        if (block.type === 'text') return { type: 'text', text: block.text };
        let input = block.startedInput;
        if (block.json !== '') input = JSON.parse(block.json);
        assert.ok(input && typeof input === 'object' && !Array.isArray(input));
        return { type: 'tool_use', id: block.id, name: block.name, input };
      });
  }

  return { message, messageDelta, errorEvent, sawStop };
}

function simpleOpenAIResponse(overrides = {}) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1,
    model: 'up-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

test('loadConfig：必填项、默认值和非法配置', () => {
  assert.throws(() => loadConfig({}), /OPENAI_MODEL/);

  const defaults = loadConfig({ OPENAI_MODEL: 'deepseek-chat' });
  assert.equal(defaults.baseUrl, 'https://api.openai.com/v1');
  assert.equal(defaults.chatCompletionsUrl, 'https://api.openai.com/v1/chat/completions');
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.port, 8787);
  assert.equal(defaults.maxTokensField, 'max_tokens');
  assert.equal(defaults.streamUsage, true);
  assert.equal(defaults.sessionHeader, '');
  assert.equal(defaults.apiKey, '');
  assert.equal(defaults.localApiKey, '');

  const custom = loadConfig({
    OPENAI_MODEL: 'm',
    OPENAI_BASE_URL: 'https://gateway.test/v1/chat/completions/',
    OPENAI_API_KEY: ' sk-1 ',
    OALINK_HOST: '0.0.0.0',
    OALINK_PORT: '0',
    OALINK_API_KEY: 'local',
    OALINK_MAX_TOKENS_FIELD: 'max_completion_tokens',
    OALINK_STREAM_USAGE: 'off',
    OALINK_SESSION_HEADER: 'x-opencode-session',
    OALINK_CONNECT_TIMEOUT_MS: '5000',
  });
  assert.equal(custom.chatCompletionsUrl, 'https://gateway.test/v1/chat/completions');
  assert.equal(custom.apiKey, 'sk-1');
  assert.equal(custom.port, 0);
  assert.equal(custom.maxTokensField, 'max_completion_tokens');
  assert.equal(custom.streamUsage, false);
  assert.equal(custom.sessionHeader, 'x-opencode-session');
  assert.equal(custom.connectTimeoutMs, 5000);

  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OPENAI_BASE_URL: 'ftp://x' }), /http/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OPENAI_BASE_URL: 'not a url' }), /URL/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OALINK_PORT: 'abc' }), /OALINK_PORT/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OALINK_PORT: '70000' }), /OALINK_PORT/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OALINK_STREAM_USAGE: 'maybe' }), /OALINK_STREAM_USAGE/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OALINK_MAX_TOKENS_FIELD: 'max_output_tokens' }), /OALINK_MAX_TOKENS_FIELD/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OALINK_SESSION_HEADER: 'bad header' }), /OALINK_SESSION_HEADER/);
  assert.throws(() => loadConfig({ OPENAI_MODEL: 'm', OALINK_SESSION_HEADER: 'x-test\r\nx-evil: 1' }), /OALINK_SESSION_HEADER/);
});

// ---------------------------------------------------------------------------
// Anthropic -> OpenAI
// ---------------------------------------------------------------------------

test('translateAnthropicRequest：system、参数、工具定义和单模型覆盖', () => {
  const warnings = [];
  const body = {
    model: 'claude-sonnet-4-5',
    system: [
      { type: 'text', text: '你是助手。', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '回答要简洁。' },
    ],
    messages: [{ role: 'user', content: '你好' }],
    max_tokens: 1024,
    temperature: 0.2,
    top_p: 0.9,
    top_k: 40,
    stop_sequences: ['STOP', ''],
    stream: true,
    tools: [
      {
        name: 'read_file',
        description: '读取文件',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        cache_control: { type: 'ephemeral' },
      },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    metadata: { user_id: 'user-1' },
    thinking: { type: 'enabled', budget_tokens: 1024 },
    service_tier: 'auto',
  };

  const out = translateAnthropicRequest(body, makeConfig(), { warn: (m) => warnings.push(m) });

  assert.equal(out.model, 'up-model');
  assert.equal(out.stream, true);
  assert.deepEqual(out.stream_options, { include_usage: true });
  assert.deepEqual(out.messages, [
    { role: 'system', content: '你是助手。\n\n回答要简洁。' },
    { role: 'user', content: '你好' },
  ]);
  assert.equal(out.max_tokens, 1024);
  assert.equal(out.temperature, 0.2);
  assert.equal(out.top_p, 0.9);
  assert.deepEqual(out.stop, ['STOP']);
  assert.equal(out.tool_choice, 'auto');
  assert.equal(out.parallel_tool_calls, false);
  assert.equal(out.user, 'user-1');
  assert.deepEqual(out.tools, [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: '读取文件',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    },
  ]);
  for (const key of ['top_k', 'thinking', 'service_tier', 'metadata', 'system']) {
    assert.equal(Object.hasOwn(out, key), false, `不应向上游发送 ${key}`);
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /web_search/);
});

test('translateAnthropicRequest：max_completion_tokens、关闭 stream_options、非流式', () => {
  const config = makeConfig({ OALINK_MAX_TOKENS_FIELD: 'max_completion_tokens', OALINK_STREAM_USAGE: 'false' });
  const body = {
    model: 'claude-haiku-4-5',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
  };
  const nonStream = translateAnthropicRequest(body, config);
  assert.equal(nonStream.max_tokens, undefined);
  assert.equal(nonStream.max_completion_tokens, 64);
  assert.equal(nonStream.stream, false);
  assert.equal(Object.hasOwn(nonStream, 'stream_options'), false);

  const streaming = translateAnthropicRequest({ ...body, stream: true }, config);
  assert.equal(streaming.stream, true);
  assert.equal(Object.hasOwn(streaming, 'stream_options'), false);
});

test('translateAnthropicRequest：工具调用与 tool_result 的完整往返结构', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 512,
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '查天气' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '内部思考', signature: 'sig' },
          { type: 'redacted_thinking', data: 'xx' },
          { type: 'text', text: '我来查一下。' },
          { type: 'tool_use', id: 'toolu_a', name: 'get_weather', input: { city: '北京' } },
          { type: 'tool_use', id: 'toolu_b', name: 'get_time', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_a', content: [{ type: 'text', text: '晴 25°C' }] },
          { type: 'tool_result', tool_use_id: 'toolu_b', content: '12:00', is_error: true },
          { type: 'text', text: '继续' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: '今天晴。' }] },
    ],
  };

  const out = translateAnthropicRequest(body, makeConfig());
  assert.deepEqual(out.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '查天气' },
    {
      role: 'assistant',
      content: '我来查一下。',
      tool_calls: [
        { id: 'toolu_a', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } },
        { id: 'toolu_b', type: 'function', function: { name: 'get_time', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'toolu_a', content: '晴 25°C' },
    { role: 'tool', tool_call_id: 'toolu_b', content: 'Error: 12:00' },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: '今天晴。' },
  ]);
});

test('translateAnthropicRequest：tool_choice 各种形态与没有工具时的处理', () => {
  const config = makeConfig();
  const base = {
    model: 'claude-sonnet-4-5',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'do_it', input_schema: { type: 'object', properties: {} } }],
  };

  assert.deepEqual(translateAnthropicRequest({ ...base, tool_choice: { type: 'any' } }, config).tool_choice, 'required');
  assert.deepEqual(translateAnthropicRequest({ ...base, tool_choice: { type: 'none' } }, config).tool_choice, 'none');
  assert.deepEqual(
    translateAnthropicRequest({ ...base, tool_choice: { type: 'tool', name: 'do_it' } }, config).tool_choice,
    { type: 'function', function: { name: 'do_it' } },
  );
  assert.equal(translateAnthropicRequest({ ...base, tool_choice: { type: 'auto' } }, config).tool_choice, 'auto');
  assert.equal(Object.hasOwn(translateAnthropicRequest({ ...base, tool_choice: { type: 'auto' } }, config), 'parallel_tool_calls'), false);

  const noChoice = translateAnthropicRequest(base, config);
  assert.equal(Object.hasOwn(noChoice, 'tool_choice'), false);
  assert.deepEqual(noChoice.tools[0], {
    type: 'function',
    function: { name: 'do_it', description: '', parameters: { type: 'object', properties: {} } },
  });

  const withoutTools = translateAnthropicRequest(
    { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], tool_choice: { type: 'any' } },
    config,
  );
  assert.equal(Object.hasOwn(withoutTools, 'tools'), false);
  assert.equal(Object.hasOwn(withoutTools, 'tool_choice'), false);

  assert.throws(
    () => translateAnthropicRequest({ ...base, tool_choice: { type: 'tool' } }, config),
    (error) => error instanceof OalinkError && error.status === 400,
  );
});

test('translateAnthropicRequest：用户图片、相邻 user 消息合并和图片估算', () => {
  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 100,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(100_000) } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/a.jpg' } }, { type: 'text', text: '再补充一句' }],
      },
    ],
  };

  const out = translateAnthropicRequest(body, makeConfig());
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].role, 'user');
  assert.deepEqual(out.messages[0].content, [
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(100_000)}` } },
    { type: 'image_url', image_url: { url: 'https://example.test/a.jpg' } },
    { type: 'text', text: '再补充一句' },
  ]);
  // base64 不能被当作文本 token 统计。
  assert.ok(estimateInputTokens(out) < 1000, `图片估算过大: ${estimateInputTokens(out)}`);
});

test('translateAnthropicRequest：不支持的块、tool_result 里的图片和错误结果', () => {
  const warnings = [];
  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 100,
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_x', name: 'parse_doc', input: {} }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_x',
            content: [
              { type: 'text', text: '结果' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
            ],
          },
          { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'doc' } },
          { type: 'text', text: '看文档' },
        ],
      },
    ],
  };
  const out = translateAnthropicRequest(body, makeConfig(), { warn: (m) => warnings.push(m) });
  assert.equal(out.messages[0].role, 'assistant');
  assert.deepEqual(out.messages[0].tool_calls, [
    { id: 'toolu_x', type: 'function', function: { name: 'parse_doc', arguments: '{}' } },
  ]);
  assert.deepEqual(out.messages[1], {
    role: 'tool',
    tool_call_id: 'toolu_x',
    content: '结果\n[image omitted: images inside tool_result are not supported]',
  });
  assert.deepEqual(out.messages[2], {
    role: 'user',
    content: '[document omitted: unsupported by OALink]\n\n看文档',
  });
});

test('translateAnthropicRequest：messages 内的 system 消息（Claude Code 2.1.355 形态）', () => {
  const warnings = [];
  const out = translateAnthropicRequest(
    {
      model: 'claude-opus-5-6',
      max_tokens: 128000,
      stream: true,
      system: [{ type: 'text', text: 'top system' }],
      messages: [
        { role: 'user', content: '只回复 OK' },
        {
          role: 'system',
          content: [
            { type: 'text', text: '# Environment' },
            { type: 'text', text: '- Platform: win32' },
          ],
        },
        { role: 'assistant', content: 'OK' },
        { role: 'system', content: '后续系统提示' },
      ],
      thinking: { type: 'adaptive', display: 'omitted' },
      context_management: { edits: [] },
      output_config: { effort: 'high' },
    },
    makeConfig(),
    { warn: (m) => warnings.push(m) },
  );
  assert.deepEqual(out.messages, [
    { role: 'system', content: 'top system' },
    { role: 'user', content: '只回复 OK' },
    { role: 'system', content: '# Environment\n\n- Platform: win32' },
    { role: 'assistant', content: 'OK' },
    { role: 'system', content: '后续系统提示' },
  ]);
  assert.equal(out.max_tokens, 128000);
  assert.equal(out.stream, true);
  for (const key of ['thinking', 'context_management', 'output_config']) {
    assert.equal(Object.hasOwn(out, key), false);
  }
  assert.equal(warnings.length, 0);
});

test('translateAnthropicRequest：只有 thinking 的 assistant 被跳过，空有效历史报错', () => {
  const out = translateAnthropicRequest(
    {
      model: 'm',
      max_tokens: 10,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: '...' }] },
        { role: 'user', content: 'hello' },
      ],
    },
    makeConfig(),
  );
  assert.deepEqual(out.messages, [
    { role: 'user', content: 'hi\n\nhello' },
  ]);

  assert.throws(
    () =>
      translateAnthropicRequest(
        { model: 'm', max_tokens: 10, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '...' }] }] },
        makeConfig(),
      ),
    (error) => error instanceof OalinkError && error.status === 400,
  );
});

test('translateAnthropicRequest：输入校验和 count_tokens 模式', () => {
  const config = makeConfig();
  const bad = (body, pattern) =>
    assert.throws(
      () => translateAnthropicRequest(body, config),
      (error) => error instanceof OalinkError && error.status === 400 && pattern.test(error.message),
    );

  bad({ model: 'm', max_tokens: 10 }, /messages/);
  bad({ model: 'm', max_tokens: 10, messages: [] }, /不能为空/);
  bad({ model: 'm', max_tokens: 10, messages: [{ role: 'developer', content: 'x' }] }, /role/);
  bad({ model: 'm', max_tokens: 10, messages: [{ role: 'system', content: 42 }] }, /content/);
  bad({ model: 'm', max_tokens: 10, messages: [{ role: 'user' }] }, /content/);
  bad({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, /max_tokens/);
  bad({ model: 'm', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] }, /max_tokens/);
  bad(
    {
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: 'x', input: 'not-object' }] }],
    },
    /tool_use.input/,
  );
  bad(
    {
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'x' }] }],
    },
    /tool_use_id/,
  );
  bad(
    {
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'x' }],
      tools: [{ type: 'custom' }],
    },
    /tools\[0\].*name/,
  );

  const countOnly = translateAnthropicRequest(
    { model: 'm', system: 'sys', messages: [{ role: 'user', content: '你好' }] },
    config,
    { requireMaxTokens: false },
  );
  assert.equal(Object.hasOwn(countOnly, 'max_tokens'), false);
  assert.equal(countOnly.stream, false);
  assert.ok(estimateInputTokens(countOnly) >= 3);
});

// ---------------------------------------------------------------------------
// OpenAI -> Anthropic 非流式
// ---------------------------------------------------------------------------

test('estimateTextTokens / estimateInputTokens：确定性估算', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('你好'), 2);
  assert.equal(estimateTextTokens('ab你好'), 3);

  const base = estimateInputTokens({
    messages: [{ role: 'user', content: 'hello' }],
  });
  const withSystem = estimateInputTokens({
    messages: [
      { role: 'system', content: 'a long system prompt here' },
      { role: 'user', content: 'hello' },
    ],
  });
  const withTools = estimateInputTokens({
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: { a: { type: 'string' } } } } }],
  });
  assert.ok(withSystem > base);
  assert.ok(withTools > base);
  assert.ok(estimateInputTokens({ messages: [] }) >= 1);
});

test('translateOpenAIResponse：文本、usage 和 stop_reason 映射', () => {
  const message = translateOpenAIResponse(
    simpleOpenAIResponse({
      choices: [{ index: 0, message: { role: 'assistant', content: '你好！' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
    }),
    'claude-test',
    { estimatedInputTokens: 99 },
  );
  assert.match(message.id, /^msg_[0-9a-f]{24}$/);
  assert.equal(message.type, 'message');
  assert.equal(message.role, 'assistant');
  assert.equal(message.model, 'claude-test');
  assert.deepEqual(message.content, [{ type: 'text', text: '你好！' }]);
  assert.equal(message.stop_reason, 'end_turn');
  assert.equal(message.stop_sequence, null);
  assert.deepEqual(message.usage, { input_tokens: 12, output_tokens: 3 });

  const cases = [
    ['length', 'max_tokens'],
    ['max_tokens', 'max_tokens'],
    ['content_filter', 'refusal'],
    ['tool_calls', 'end_turn'],
    [null, 'end_turn'],
    [undefined, 'end_turn'],
  ];
  for (const [finishReason, expected] of cases) {
    const msg = translateOpenAIResponse(
      simpleOpenAIResponse({
        choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: finishReason }],
      }),
      'claude-test',
    );
    assert.equal(msg.stop_reason, expected, `finish_reason=${finishReason}`);
  }
});

test('translateOpenAIResponse：工具调用、参数兜底、旧式 function_call 和缺省字段', () => {
  const warnings = [];
  const message = translateOpenAIResponse(
    simpleOpenAIResponse({
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } },
              { id: 'call_2', type: 'function', function: { name: 'broken', arguments: '{not json' } },
              { id: 'call_3', type: 'function', function: { name: 'array_args', arguments: '[1,2]' } },
              { type: 'function', function: { name: 'no_id', arguments: '' } },
              { id: 'call_5', type: 'function', function: { arguments: '{}' } },
            ],
            function_call: { name: 'legacy_fn', arguments: '{"a":1}' },
          },
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 7 },
    }),
    'claude-test',
    { warn: (m) => warnings.push(m) },
  );

  assert.equal(message.stop_reason, 'tool_use');
  assert.equal(message.content.length, 5);
  assert.deepEqual(message.content[0], {
    type: 'tool_use',
    id: 'call_1',
    name: 'get_weather',
    input: { city: '上海' },
  });
  assert.deepEqual(message.content[1], { type: 'tool_use', id: 'call_2', name: 'broken', input: {} });
  assert.deepEqual(message.content[2], { type: 'tool_use', id: 'call_3', name: 'array_args', input: {} });
  assert.match(message.content[3].id, /^toolu_[0-9a-f]{24}$/);
  assert.deepEqual({ ...message.content[3], id: 'X' }, { type: 'tool_use', id: 'X', name: 'no_id', input: {} });
  assert.match(message.content[4].id, /^toolu_[0-9a-f]{24}$/);
  assert.deepEqual(
    { ...message.content[4], id: 'X' },
    { type: 'tool_use', id: 'X', name: 'legacy_fn', input: { a: 1 } },
  );
  assert.deepEqual(message.usage, { input_tokens: 20, output_tokens: 7 });
  assert.equal(warnings.length, 3);
});

test('translateOpenAIResponse：内容分片数组、refusal 和 usage 兜底', () => {
  const fromParts = translateOpenAIResponse(
    simpleOpenAIResponse({
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'A' },
              { type: 'text', text: { value: 'B' } },
              'C',
            ],
            refusal: '不应使用',
          },
        },
      ],
      usage: undefined,
    }),
    'claude-test',
    { estimatedInputTokens: 77 },
  );
  assert.deepEqual(fromParts.content, [{ type: 'text', text: 'ABC' }]);
  assert.equal(fromParts.usage.input_tokens, 77);
  assert.ok(fromParts.usage.output_tokens > 0);

  const refusalOnly = translateOpenAIResponse(
    simpleOpenAIResponse({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '', refusal: '无法协助。' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    }),
    'claude-test',
    { estimatedInputTokens: 77 },
  );
  assert.deepEqual(refusalOnly.content, [{ type: 'text', text: '无法协助。' }]);
  assert.deepEqual(refusalOnly.usage, { input_tokens: 0, output_tokens: 0 });

  const alternateUsage = translateOpenAIResponse(
    simpleOpenAIResponse({ usage: { input_tokens: 4, output_tokens: 2 } }),
    'claude-test',
  );
  assert.deepEqual(alternateUsage.usage, { input_tokens: 4, output_tokens: 2 });

  assert.equal(extractOpenAIText(null), '');
  assert.equal(extractOpenAIText([{ type: 'other' }, null]), '');
});

test('translateOpenAIResponse：上游响应结构非法时报 502', () => {
  assert.throws(
    () => translateOpenAIResponse(null, 'm'),
    (error) => error instanceof OalinkError && error.status === 502,
  );
  assert.throws(
    () => translateOpenAIResponse({ choices: [] }, 'm'),
    (error) => error instanceof OalinkError && error.status === 502,
  );
  assert.equal(mapStopReason('stop', true), 'tool_use');
  assert.deepEqual(
    parseToolArguments('{"ok":true}', () => {
      throw new Error('不应有警告');
    }),
    { ok: true },
  );
});

// ---------------------------------------------------------------------------
// SSE 解析
// ---------------------------------------------------------------------------

test('parseSSE：字节分片、CRLF、注释、多行 data 和 EOF 尾事件', async () => {
  const raw =
    ': keepalive\r\n\r\n' +
    'event: message\r\n' +
    'data: {"text":"你好"}\r\n' +
    'data: 第二行\r\n\r\n' +
    'data:no-space\n\n' +
    'data: tail';
  const events = await collect(parseSSE(byteStream(splitBytes(raw, 2))));
  assert.deepEqual(events, [
    { event: 'message', data: '{"text":"你好"}\n第二行' },
    { event: undefined, data: 'no-space' },
    { event: undefined, data: 'tail' },
  ]);
});

test('iterateOpenAIChunks：读取 chunk、跳过坏数据、遇到 [DONE] 立即停止', async () => {
  const warnings = [];
  const raw =
    ': ping\n\n' +
    sseFrame({ choices: [{ index: 0, delta: { content: 'he' } }] }) +
    'data: {broken}\n\n' +
    sseFrame({ choices: [{ index: 0, delta: { content: 'llo' } }] }) +
    'data: [DONE]\n\n' +
    sseFrame({ choices: [{ index: 0, delta: { content: 'ignored' } }] });
  const chunks = await collect(
    iterateOpenAIChunks(byteStream(splitBytes(raw, 3)), { onWarning: (m) => warnings.push(m) }),
  );
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].choices[0].delta.content, 'he');
  assert.equal(chunks[1].choices[0].delta.content, 'llo');
  assert.equal(warnings.length, 1);
});

test('iterateOpenAIChunks：没有 [DONE] 也能在 EOF 结束；首个数据非法时报 502', async () => {
  const chunks = await collect(
    iterateOpenAIChunks(
      byteStream([sseFrame({ choices: [{ index: 0, delta: { content: 'eof' } }] })]),
    ),
  );
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].choices[0].delta.content, 'eof');

  await assert.rejects(
    collect(iterateOpenAIChunks(byteStream(['data: not-json\n\n']))),
    (error) => error instanceof OalinkError && error.status === 502,
  );
  await assert.rejects(
    collect(iterateOpenAIChunks(byteStream(['data: 123\n\n']))),
    (error) => error instanceof OalinkError && error.status === 502,
  );
  // 非 SSE 的 parseSSE 输入
  await assert.rejects(collect(parseSSE(null)), /ReadableStream/);
});

// ---------------------------------------------------------------------------
// StreamTranslator
// ---------------------------------------------------------------------------

test('StreamTranslator：纯文本流、usage 和事件顺序', () => {
  const translator = new StreamTranslator({ model: 'claude-test', estimatedInputTokens: 50 });
  const events = [];
  events.push(...translator.startEvents());
  events.push(...translator.startEvents()); // 幂等
  events.push(...translator.processChunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }));
  events.push(...translator.processChunk({ choices: [{ index: 0, delta: { content: '你' }, finish_reason: null }] }));
  events.push(...translator.processChunk({ choices: [{ index: 0, delta: { content: '好' }, finish_reason: 'stop' }] }));
  events.push(...translator.processChunk({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 2 } }));
  events.push(...translator.finishEvents());
  events.push(...translator.finishEvents()); // 幂等

  assert.deepEqual(
    events.map((event) => event.event),
    [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ],
  );
  assert.equal(events[0].data.message.usage.input_tokens, 50);
  assert.equal(events[0].data.message.id, translator.messageId);
  assert.deepEqual(events[2].data.delta, { type: 'text_delta', text: '你' });
  assert.deepEqual(events[3].data.delta, { type: 'text_delta', text: '好' });
  const rebuilt = reconstructAnthropicStream(events);
  assert.equal(rebuilt.message.content[0].text, '你好');
  assert.equal(rebuilt.message.stop_reason, 'end_turn');
  assert.deepEqual(rebuilt.message.usage, { input_tokens: 12, output_tokens: 2 });
  assert.equal(rebuilt.sawStop, true);
  assert.equal(translator.finalStopReason, 'end_turn');
});

test('StreamTranslator：流式工具调用分片、并行交错、name 重复与文本混合', () => {
  const warnings = [];
  const translator = new StreamTranslator({
    model: 'claude-test',
    estimatedInputTokens: 30,
    warn: (m) => warnings.push(m),
  });
  const events = [];
  events.push(...translator.startEvents());
  events.push(...translator.processChunk({ choices: [{ index: 0, delta: { content: '先查一下。' }, finish_reason: null }] }));
  events.push(
    ...translator.processChunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_', arguments: '' } }],
          },
          finish_reason: null,
        },
      ],
    }),
  );
  events.push(
    ...translator.processChunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }],
          },
          finish_reason: null,
        },
      ],
    }),
  );
  events.push(
    ...translator.processChunk({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { name: 'weather', arguments: '{"city":' } }] },
          finish_reason: null,
        },
      ],
    }),
  );
  events.push(
    ...translator.processChunk({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] },
          finish_reason: null,
        },
      ],
    }),
  );
  events.push(
    ...translator.processChunk({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 1, function: { name: 'get_time' } }] },
          finish_reason: 'stop',
        },
      ],
    }),
  );
  // 工具块在 finishEvents 之前不能出现
  assert.equal(events.some((event) => event.event === 'content_block_start' && event.data.content_block.type === 'tool_use'), false);

  events.push(...translator.processChunk({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 20 } }));
  events.push(...translator.finishEvents());

  const rebuilt = reconstructAnthropicStream(events);
  assert.deepEqual(rebuilt.message.content, [
    { type: 'text', text: '先查一下。' },
    { type: 'tool_use', id: 'call_a', name: 'get_weather', input: { city: '北京' } },
    { type: 'tool_use', id: 'call_b', name: 'get_time', input: { tz: 'UTC' } },
  ]);
  assert.equal(rebuilt.message.stop_reason, 'tool_use');
  assert.deepEqual(rebuilt.message.usage, { input_tokens: 40, output_tokens: 20 });
  assert.equal(warnings.length, 0);

  const toolStarts = events.filter(
    (event) => event.event === 'content_block_start' && event.data.content_block.type === 'tool_use',
  );
  assert.deepEqual(toolStarts.map((event) => event.data.index), [1, 2]);
  const toolDeltas = events.filter((event) => event.data.delta?.type === 'input_json_delta');
  assert.equal(toolDeltas[0].data.delta.partial_json, '{"city":"北京"}');
  assert.equal(toolDeltas[1].data.delta.partial_json, '{"tz":"UTC"}');
});

test('StreamTranslator：非法参数、缺 name、缺 id、空参数和没有 usage 的兜底', () => {
  const warnings = [];
  const translator = new StreamTranslator({
    model: 'claude-test',
    estimatedInputTokens: 21,
    warn: (m) => warnings.push(m),
  });
  const events = [...translator.startEvents()];
  const chunk = (toolCalls, finishReason = null) => ({
    choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: finishReason }],
  });
  events.push(
    ...translator.processChunk(
      chunk([
        { index: 0, function: { name: 'bad_json', arguments: '{oops' } },
        { index: 1, id: 'call_1', function: { name: 'array_args', arguments: '[1,2]' } },
        { index: 2, function: { arguments: '{"ignored":true}' } },
        { index: 3, id: 'call_3', function: { name: 'empty_args', arguments: '' } },
        { index: 4, function: { name: 'good', arguments: '{"x":1}' } },
      ]),
    ),
  );
  events.push(...translator.finishEvents());

  const rebuilt = reconstructAnthropicStream(events);
  assert.deepEqual(rebuilt.message.content, [
    { type: 'tool_use', id: rebuilt.message.content[0].id, name: 'bad_json', input: {} },
    { type: 'tool_use', id: 'call_1', name: 'array_args', input: {} },
    { type: 'tool_use', id: 'call_3', name: 'empty_args', input: {} },
    { type: 'tool_use', id: rebuilt.message.content[3].id, name: 'good', input: { x: 1 } },
  ]);
  assert.match(rebuilt.message.content[0].id, /^toolu_[0-9a-f]{24}$/);
  assert.match(rebuilt.message.content[3].id, /^toolu_[0-9a-f]{24}$/);
  assert.equal(rebuilt.message.stop_reason, 'tool_use');
  assert.equal(rebuilt.message.usage.input_tokens, 21);
  assert.ok(rebuilt.message.usage.output_tokens > 0);
  assert.ok(warnings.some((m) => m.includes('bad_json')));
  assert.ok(warnings.some((m) => m.includes('array_args')));
  assert.ok(warnings.some((m) => m.includes('缺少函数名')));

  const deltaCount = events.filter((event) => event.data.delta?.type === 'input_json_delta').length;
  assert.equal(deltaCount, 1);
});

test('StreamTranslator：容忍重复、逐步增长或整体替换的工具参数快照', () => {
  const warnings = [];
  const translator = new StreamTranslator({
    model: 'claude-test',
    estimatedInputTokens: 5,
    warn: (m) => warnings.push(m),
  });
  const events = [...translator.startEvents()];
  const chunk = (index, name, args) => {
    const fn = { arguments: args };
    if (name !== undefined) fn.name = name;
    return {
      choices: [{ index: 0, delta: { tool_calls: [{ index, function: fn }] }, finish_reason: null }],
    };
  };
  events.push(...translator.processChunk(chunk(0, 'snap', '{"a":')));
  events.push(...translator.processChunk(chunk(0, 'snap', '{"a":1}')));
  events.push(...translator.processChunk(chunk(0, 'snap', '{"a":1}')));
  events.push(...translator.processChunk(chunk(1, 'replace', '{"b":1}')));
  events.push(...translator.processChunk(chunk(1, 'replace', '{"b":2}')));
  events.push(...translator.processChunk(chunk(2, 'normal', '{"c":')));
  events.push(...translator.processChunk(chunk(2, undefined, '3}')));
  events.push(...translator.finishEvents());

  const rebuilt = reconstructAnthropicStream(events);
  assert.deepEqual(rebuilt.message.content, [
    { type: 'tool_use', id: rebuilt.message.content[0].id, name: 'snap', input: { a: 1 } },
    { type: 'tool_use', id: rebuilt.message.content[1].id, name: 'replace', input: { b: 2 } },
    { type: 'tool_use', id: rebuilt.message.content[2].id, name: 'normal', input: { c: 3 } },
  ]);
  assert.equal(rebuilt.message.stop_reason, 'tool_use');
  assert.equal(warnings.length, 0);
});

test('StreamTranslator：只有 tool_calls finish_reason 但没有工具块时 stop_reason 为 end_turn', () => {
  const translator = new StreamTranslator({ model: 'claude-test', estimatedInputTokens: 5 });
  const events = [...translator.startEvents()];
  events.push(
    ...translator.processChunk({
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'tool_calls' }],
    }),
  );
  events.push(...translator.finishEvents());
  const rebuilt = reconstructAnthropicStream(events);
  assert.equal(rebuilt.message.stop_reason, 'end_turn');
  assert.deepEqual(rebuilt.message.content, [{ type: 'text', text: 'hi' }]);
});

test('StreamTranslator：内容分片数组、refusal、旧式 function_call 和 chunk 内错误', () => {
  const translator = new StreamTranslator({ model: 'claude-test', estimatedInputTokens: 5 });
  const events = [...translator.startEvents()];
  events.push(
    ...translator.processChunk({
      choices: [
        {
          index: 0,
          delta: {
            content: [{ type: 'text', text: 'A' }, { type: 'text', text: { value: 'B' } }],
            function_call: { name: 'legacy_fn', arguments: '{"a":' },
          },
        },
      ],
    }),
  );
  events.push(
    ...translator.processChunk({
      choices: [{ index: 0, delta: { function_call: { arguments: '1}' } } }],
    }),
  );
  events.push(
    ...translator.processChunk({
      choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }],
    }),
  );
  events.push(...translator.finishEvents());
  const rebuilt = reconstructAnthropicStream(events);
  // 有工具调用时优先 tool_use，而不是 content_filter。
  assert.equal(rebuilt.message.stop_reason, 'tool_use');
  assert.equal(rebuilt.message.content[0].text, 'AB');
  assert.equal(rebuilt.message.content[1].name, 'legacy_fn');
  assert.deepEqual(rebuilt.message.content[1].input, { a: 1 });

  const refusalTranslator = new StreamTranslator({ model: 'claude-test' });
  const refusalEvents = [...refusalTranslator.startEvents()];
  refusalEvents.push(
    ...refusalTranslator.processChunk({
      choices: [{ index: 0, delta: { content: '', refusal: '不能帮助。' }, finish_reason: 'content_filter' }],
    }),
  );
  refusalEvents.push(...refusalTranslator.finishEvents());
  const refusalRebuilt = reconstructAnthropicStream(refusalEvents);
  assert.equal(refusalRebuilt.message.stop_reason, 'refusal');
  assert.equal(refusalRebuilt.message.content[0].text, '不能帮助。');

  const errorTranslator = new StreamTranslator({ model: 'claude-test' });
  assert.throws(
    () => errorTranslator.processChunk({ error: { message: 'quota exceeded' } }),
    (error) => error instanceof OalinkError && error.status === 502 && /quota exceeded/.test(error.message),
  );
});

test('streamEventsFromMessage：把完整消息合成为合法 SSE 事件', () => {
  const events = streamEventsFromMessage({
    id: 'msg_abc',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content: [
      { type: 'text', text: '先看看。' },
      { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } },
      { type: 'tool_use', id: 'call_2', name: 'empty', input: {} },
    ],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 9, output_tokens: 4 },
  });
  assert.deepEqual(
    events.map((event) => event.event),
    [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ],
  );
  const rebuilt = reconstructAnthropicStream(events);
  assert.equal(rebuilt.sawStop, true);
  assert.deepEqual(rebuilt.message.content, [
    { type: 'text', text: '先看看。' },
    { type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } },
    { type: 'tool_use', id: 'call_2', name: 'empty', input: {} },
  ]);
  assert.equal(rebuilt.message.stop_reason, 'tool_use');
  assert.deepEqual(rebuilt.message.usage, { input_tokens: 9, output_tokens: 4 });
  assert.equal(formatSSE(events[0]).startsWith('event: message_start\ndata: '), true);
  assert.deepEqual(toAnthropicErrorBody('api_error', 'x'), { type: 'error', error: { type: 'api_error', message: 'x' } });
});

// ---------------------------------------------------------------------------
// 端到端：HTTP 代理 + Mock OpenAI 上游
// ---------------------------------------------------------------------------

test('E2E 非流式：鉴权、模型覆盖、工具字段透传、count_tokens 和错误格式', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        simpleOpenAIResponse({
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
      ),
    );
  });
  const proxy = await startProxy({
    OPENAI_BASE_URL: mock.baseUrl,
    OPENAI_MODEL: 'deepseek-chat',
    OPENAI_API_KEY: 'sk-upstream',
    OALINK_API_KEY: 'local-secret',
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const body = {
    model: 'claude-sonnet-4-5',
    max_tokens: 256,
    system: 'be brief',
    messages: [
      { role: 'user', content: 'ping' },
      { role: 'system', content: [{ type: 'text', text: 'env info' }] },
    ],
    stream: false,
  };

  // 缺少 / 错误鉴权
  const noAuth = await postMessages(proxy.url, body);
  assert.equal(noAuth.status, 401);
  assert.deepEqual(await noAuth.json(), {
    type: 'error',
    error: { type: 'authentication_error', message: 'OALINK_API_KEY 缺失或不正确' },
  });
  const wrongAuth = await postMessages(proxy.url, body, { 'x-api-key': 'wrong' });
  assert.equal(wrongAuth.status, 401);
  assert.equal(mock.requests.length, 0);

  // x-api-key 鉴权成功，查询参数 ?beta=true 被忽略
  const response = await postMessages(`${proxy.url}/v1/messages?beta=true`, body, {
    'x-api-key': 'local-secret',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'some-beta',
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const message = await response.json();
  assert.equal(message.type, 'message');
  assert.equal(message.role, 'assistant');
  assert.equal(message.model, 'claude-sonnet-4-5');
  assert.deepEqual(message.content, [{ type: 'text', text: 'pong' }]);
  assert.equal(message.stop_reason, 'end_turn');
  assert.deepEqual(message.usage, { input_tokens: 10, output_tokens: 2 });

  assert.equal(mock.requests.length, 1);
  const upstreamReq = mock.requests[0];
  assert.equal(upstreamReq.method, 'POST');
  assert.equal(upstreamReq.url, '/v1/chat/completions');
  assert.equal(upstreamReq.headers.authorization, 'Bearer sk-upstream');
  assert.equal(upstreamReq.headers.accept, 'application/json');
  assert.equal(upstreamReq.body.model, 'deepseek-chat');
  assert.equal(upstreamReq.body.stream, false);
  assert.equal(upstreamReq.body.max_tokens, 256);
  assert.equal(Object.hasOwn(upstreamReq.body, 'stream_options'), false);
  assert.deepEqual(upstreamReq.body.messages, [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'ping' },
    { role: 'system', content: 'env info' },
  ]);

  // Bearer 鉴权 + count_tokens：只本地估算，不打上游
  const countResponse = await fetch(`${proxy.url}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-secret' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      system: 'be brief',
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(countResponse.status, 200);
  const counted = await countResponse.json();
  assert.equal(Number.isInteger(counted.input_tokens) && counted.input_tokens > 0, true);
  assert.deepEqual(Object.keys(counted), ['input_tokens']);
  assert.equal(mock.requests.length, 1);

  // healthz 不需要鉴权
  const health = await fetch(`${proxy.url}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  // 请求校验错误
  const missingMax = await postMessages(
    proxy.url,
    { model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'x' }] },
    { 'x-api-key': 'local-secret' },
  );
  assert.equal(missingMax.status, 400);
  assert.equal((await missingMax.json()).error.type, 'invalid_request_error');

  const badJson = await postMessages(proxy.url, '{bad json', { 'x-api-key': 'local-secret' });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).type, 'error');

  const notFound = await fetch(`${proxy.url}/v1/unknown`, { method: 'POST' });
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error.type, 'not_found_error');

  const methodNotAllowed = await fetch(`${proxy.url}/v1/messages`, { method: 'GET' });
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('allow'), 'POST');
  assert.equal(mock.requests.length, 1);
});

test('E2E 流式文本：SSE 事件转换、usage 和上游请求参数', async (t) => {
  const mock = await startMock(async ({ res, body }) => {
    assert.equal(body.stream, true);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(
      'data: {"id":"x","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\r\n\r\n',
    );
    res.write(': keepalive\n\n');
    res.write('data: {"choices":[{"index":0,"delta":{"content":"你');
    res.write('好"}}]}\n\n');
    res.write('data: {"choices":[{"index":0,"delta":{"content":"，世界"},"finish_reason":"stop"}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":18,"completion_tokens":5}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const proxy = await startProxy({
    OPENAI_BASE_URL: mock.baseUrl,
    OPENAI_MODEL: 'qwen-plus',
    OPENAI_API_KEY: 'sk-upstream',
    OALINK_API_KEY: 'local-secret',
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const response = await postMessages(
    proxy.url,
    {
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      system: [{ type: 'text', text: 'sys-a' }, { type: 'text', text: 'sys-b' }],
      messages: [{ role: 'user', content: '你好' }],
      stream: true,
    },
    { Authorization: 'Bearer local-secret' },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.match(response.headers.get('cache-control'), /no-cache/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');

  const events = await readAnthropicSSE(response);
  assert.deepEqual(
    events.map((event) => event.event),
    [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ],
  );
  const rebuilt = reconstructAnthropicStream(events);
  assert.equal(rebuilt.message.content[0].text, '你好，世界');
  assert.equal(rebuilt.message.stop_reason, 'end_turn');
  assert.deepEqual(rebuilt.message.usage, { input_tokens: 18, output_tokens: 5 });
  assert.equal(rebuilt.message.model, 'claude-sonnet-4-5');
  assert.ok(events[0].data.message.usage.input_tokens > 0);
  assert.equal(rebuilt.sawStop, true);

  assert.equal(mock.requests.length, 1);
  const upstreamReq = mock.requests[0];
  assert.equal(upstreamReq.headers.authorization, 'Bearer sk-upstream');
  assert.equal(upstreamReq.headers.accept, 'text/event-stream');
  assert.equal(upstreamReq.body.model, 'qwen-plus');
  assert.equal(upstreamReq.body.stream, true);
  assert.equal(upstreamReq.body.max_tokens, 512);
  assert.deepEqual(upstreamReq.body.stream_options, { include_usage: true });
  assert.deepEqual(upstreamReq.body.messages[0], { role: 'system', content: 'sys-a\n\nsys-b' });
});

test('E2E 工具调用完整往返：流式 tool_use -> Claude 执行 -> tool_result -> 最终文本', async (t) => {
  const mock = await startMock(async ({ res, info }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (info.index === 0) {
      res.write(
        sseFrame({
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'read_', arguments: '' } }],
              },
              finish_reason: null,
            },
          ],
        }),
      );
      res.write(
        sseFrame({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: '{"path":' } }] },
              finish_reason: null,
            },
          ],
        }),
      );
      res.write(
        sseFrame({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        }),
      );
      res.write(sseFrame({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 9 } }));
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      res.write(sseFrame({ choices: [{ index: 0, delta: { content: '文件开头是 ' }, finish_reason: null }] }));
      res.write(
        sseFrame({
          choices: [{ index: 0, delta: { content: '# OALink' }, finish_reason: 'stop' }],
        }),
      );
      res.write(sseFrame({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 8 } }));
      res.write('data: [DONE]\n\n');
      res.end();
    }
  });
  const proxy = await startProxy({
    OPENAI_BASE_URL: mock.baseUrl,
    OPENAI_MODEL: 'deepseek-chat',
    OPENAI_API_KEY: 'sk-upstream',
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const tools = [
    {
      name: 'read_file',
      description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ];

  // 第一轮：模型请求调用工具
  const firstResponse = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 512,
    stream: true,
    tools,
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: '读取 README.md' }],
  });
  assert.equal(firstResponse.status, 200);
  const firstEvents = await readAnthropicSSE(firstResponse);
  const first = reconstructAnthropicStream(firstEvents);
  assert.deepEqual(first.message.content, [
    { type: 'tool_use', id: 'call_abc', name: 'read_file', input: { path: 'README.md' } },
  ]);
  assert.equal(first.message.stop_reason, 'tool_use');
  assert.deepEqual(first.message.usage, { input_tokens: 30, output_tokens: 9 });
  assert.equal(first.sawStop, true);

  // 第二轮：Claude Code 回传 assistant tool_use + user tool_result
  const secondResponse = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 512,
    stream: true,
    tools,
    messages: [
      { role: 'user', content: '读取 README.md' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_abc', name: 'read_file', input: { path: 'README.md' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_abc', content: '# OALink\nproxy' }],
      },
    ],
  });
  assert.equal(secondResponse.status, 200);
  const secondEvents = await readAnthropicSSE(secondResponse);
  const second = reconstructAnthropicStream(secondEvents);
  assert.equal(second.message.content[0].text, '文件开头是 # OALink');
  assert.equal(second.message.stop_reason, 'end_turn');
  assert.deepEqual(second.message.usage, { input_tokens: 50, output_tokens: 8 });
  assert.equal(second.sawStop, true);

  assert.equal(mock.requests.length, 2);
  const firstUpstream = mock.requests[0].body;
  assert.equal(firstUpstream.model, 'deepseek-chat');
  assert.equal(firstUpstream.tool_choice, 'auto');
  assert.equal(firstUpstream.stream_options.include_usage, true);
  assert.deepEqual(firstUpstream.tools, [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    },
  ]);

  const secondUpstream = mock.requests[1].body;
  assert.deepEqual(secondUpstream.messages, [
    { role: 'user', content: '读取 README.md' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_abc', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_abc', content: '# OALink\nproxy' },
  ]);
});

test('E2E 兼容：上游拒绝 stream_options 时去掉字段重试一次，并用估算补齐 usage', async (t) => {
  const mock = await startMock(async ({ res, body }) => {
    if (body.stream_options) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'stream_options is not supported by this server' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseFrame({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });
  const proxy = await startProxy({
    OPENAI_BASE_URL: mock.baseUrl,
    OPENAI_MODEL: 'compatible-model',
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const response = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 32,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 200);
  const events = await readAnthropicSSE(response);
  const rebuilt = reconstructAnthropicStream(events);
  assert.deepEqual(rebuilt.message.content, [{ type: 'text', text: 'ok' }]);
  assert.equal(rebuilt.message.stop_reason, 'end_turn');
  assert.ok(rebuilt.message.usage.input_tokens > 0);
  assert.equal(rebuilt.message.usage.output_tokens, 1);

  assert.equal(mock.requests.length, 2);
  assert.deepEqual(mock.requests[0].body.stream_options, { include_usage: true });
  assert.equal(Object.hasOwn(mock.requests[1].body, 'stream_options'), false);
  assert.equal(mock.requests[1].body.stream, true);
  assert.equal(mock.requests[1].body.model, 'compatible-model');
});

test('E2E 兼容：上游忽略 stream:true 返回普通 JSON 时合成 Anthropic SSE', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        simpleOpenAIResponse({
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '完整回答',
                tool_calls: [{ id: 'call_json', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 4 },
        }),
      ),
    );
  });
  const proxy = await startProxy({ OPENAI_BASE_URL: mock.baseUrl, OPENAI_MODEL: 'compat' });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const response = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 32,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const events = await readAnthropicSSE(response);
  const rebuilt = reconstructAnthropicStream(events);
  assert.deepEqual(rebuilt.message.content, [
    { type: 'text', text: '完整回答' },
    { type: 'tool_use', id: 'call_json', name: 'lookup', input: { q: 'x' } },
  ]);
  assert.equal(rebuilt.message.stop_reason, 'tool_use');
  assert.deepEqual(rebuilt.message.usage, { input_tokens: 11, output_tokens: 4 });
  assert.equal(rebuilt.sawStop, true);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0].headers.accept, 'text/event-stream');
});

test('E2E 会话粘性：把 Claude Code 会话头 / metadata.session_id 稳定传给上游', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify(
        simpleOpenAIResponse({
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
      ),
    );
  });
  const proxy = await startProxy({
    OPENAI_BASE_URL: mock.baseUrl,
    OPENAI_MODEL: 'opencode-model',
    OALINK_SESSION_HEADER: 'x-opencode-session',
  });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const send = async (extraBody = {}, headers = {}) => {
    const response = await postMessages(
      proxy.url,
      {
        model: 'claude-opus-5-6',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hi' }],
        ...extraBody,
      },
      headers,
    );
    assert.equal(response.status, 200);
    await response.json();
  };

  // 1. Claude Code 的会话头优先于 metadata
  await send(
    { metadata: { user_id: JSON.stringify({ session_id: 'meta-ignored' }) } },
    { 'x-claude-code-session-id': 'sess-from-header-1' },
  );
  // 2. 没有会话头时，从 Claude Code 的 JSON metadata.user_id 里取 session_id
  await send({ metadata: { user_id: JSON.stringify({ session_id: 'sess-from-meta-1' }) } });
  // 3. 非 JSON 的 user_id 不回传原值，而是生成稳定的哈希会话 ID
  await send({ metadata: { user_id: 'user_abc_account_x_session_y' } });
  await send({ metadata: { user_id: 'user_abc_account_x_session_y' } });

  assert.equal(mock.requests.length, 4);
  assert.equal(mock.requests[0].headers['x-opencode-session'], 'sess-from-header-1');
  assert.equal(mock.requests[1].headers['x-opencode-session'], 'sess-from-meta-1');
  const third = mock.requests[2].headers['x-opencode-session'];
  const fourth = mock.requests[3].headers['x-opencode-session'];
  assert.match(third, /^oalink-[0-9a-f]{32}$/);
  assert.equal(third, fourth);
  assert.notEqual(third, 'user_abc_account_x_session_y');
});

test('E2E 错误：上游 429 映射为 Anthropic 错误并透传 Retry-After', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '7' });
    res.end(JSON.stringify({ error: { message: 'too many requests', type: 'rate_limit_error' } }));
  });
  const proxy = await startProxy({ OPENAI_BASE_URL: mock.baseUrl, OPENAI_MODEL: 'compat' });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const response = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 32,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 429);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('retry-after'), '7');
  const error = await response.json();
  assert.equal(error.type, 'error');
  assert.equal(error.error.type, 'rate_limit_error');
  assert.match(error.error.message, /too many requests/);
  assert.equal(mock.requests.length, 1);
});

test('E2E 错误：上游流中途断开时发送 SSE error 事件', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseFrame({ choices: [{ index: 0, delta: { content: '部分' }, finish_reason: null }] }));
    setTimeout(() => res.destroy(), 30);
  });
  const proxy = await startProxy({ OPENAI_BASE_URL: mock.baseUrl, OPENAI_MODEL: 'compat' });
  t.after(async () => {
    await proxy.close();
    await mock.close();
  });

  const response = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 32,
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 200);
  const events = await readAnthropicSSE(response);
  const rebuilt = reconstructAnthropicStream(events);
  assert.equal(rebuilt.sawStop, false);
  assert.ok(rebuilt.errorEvent, '应该收到 error 事件');
  assert.equal(rebuilt.errorEvent.type, 'error');
  assert.equal(rebuilt.errorEvent.error.type, 'api_error');
  assert.match(rebuilt.errorEvent.error.message, /上游流中断/);
  assert.ok(events.some((event) => event.data.delta?.type === 'text_delta' && event.data.delta.text === '部分'));
  assert.equal(events.at(-1).event, 'error');
});

test('E2E 取消：客户端中断流式请求会取消上游请求', async (t) => {
  let upstreamClosedResolve;
  const upstreamClosed = new Promise((resolve) => {
    upstreamClosedResolve = resolve;
  });
  let interval;
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sseFrame({ choices: [{ index: 0, delta: { content: 'start' }, finish_reason: null }] }));
    interval = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(sseFrame({ choices: [{ index: 0, delta: { content: '.' }, finish_reason: null }] }));
      }
    }, 30);
    res.on('close', () => {
      clearInterval(interval);
      upstreamClosedResolve();
    });
  });
  const proxy = await startProxy({ OPENAI_BASE_URL: mock.baseUrl, OPENAI_MODEL: 'compat' });
  t.after(async () => {
    clearInterval(interval);
    await proxy.close();
    await mock.close();
  });

  const controller = new AbortController();
  const response = await fetch(`${proxy.url}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 32,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  controller.abort();
  await reader.cancel().catch(() => {});

  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('上游连接在 3000ms 内没有被取消')), 3000);
    timer.unref?.();
  });
  await Promise.race([upstreamClosed, timeout]);
});

test('E2E 上游不可达：返回 Anthropic 格式的 502', async (t) => {
  // 先占用一个端口再关闭，拿到一个几乎肯定没人监听的地址。
  const probe = http.createServer();
  const deadUrl = await listen(probe);
  await closeServer(probe);

  const proxy = await startProxy({
    OPENAI_BASE_URL: `${deadUrl}/v1`,
    OPENAI_MODEL: 'compat',
    OALINK_CONNECT_TIMEOUT_MS: '2000',
  });
  t.after(async () => {
    await proxy.close();
  });

  const response = await postMessages(proxy.url, {
    model: 'claude-sonnet-4-5',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(response.status, 502);
  const error = await response.json();
  assert.equal(error.type, 'error');
  assert.equal(error.error.type, 'api_error');
  assert.match(error.error.message, /无法连接上游/);
});
