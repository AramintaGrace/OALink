# OALink

**简体中文** | [English](README.en.md)

轻量协议转换代理：**把 OpenAI Chat Completions API 转换成 Anthropic Messages API**，供 Claude Code 和任意 OpenAI 兼容上游使用。零第三方依赖，Node.js 20+，只有一个运行文件 `oalink.mjs`。

## 快速开始

需要 Node.js 20+。

### 一键启动（推荐）

在项目目录运行对应平台的脚本即可：

```powershell
# Windows（PowerShell）
.\start-oalink.ps1
```

```bash
# Linux / macOS
./start-oalink.sh
```

脚本会自动完成：首次运行从 `.env.example` 生成 `.env` 并打开/提示编辑；检查 Node.js 版本；在后台启动 `node --env-file=.env oalink.mjs`，日志写入 `logs/`；等待 `/healthz` 通过后打印服务地址；如果 OALink 已在运行则直接提示，不会重复启动。

> PowerShell 默认执行策略可能拦截本地 `.ps1`，如遇拦截可运行 `powershell -ExecutionPolicy Bypass -File .\start-oalink.ps1`。

启动成功会看到：

```text
[oalink] v1.0.0 已启动: http://127.0.0.1:8787
[oalink] 上游: https://api.deepseek.com/v1/chat/completions  模型: deepseek-chat
```

检查服务：

```bash
curl http://127.0.0.1:8787/healthz
# {"status":"ok"}
```

### 让 Claude Code 指向代理

PowerShell：

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_AUTH_TOKEN = "local-token"   # 与 OALINK_API_KEY 保持一致
claude
```

bash / zsh：

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="local-token"
claude
```

说明：

- `ANTHROPIC_AUTH_TOKEN` 会以 `Authorization: Bearer` 发送；Claude Code 使用 `ANTHROPIC_API_KEY` 时则以 `x-api-key` 发送。两种方式 OALink 都接受。
- 不需要设置 `ANTHROPIC_MODEL`。Claude Code 发来任何模型名，OALink 都会使用 `OPENAI_MODEL` 请求上游；响应中仍回显客户端请求的模型名。
- Claude Code 的后台/小模型任务同样会使用这一个上游模型。
- 如果同时设置了 `ANTHROPIC_API_KEY`，Claude Code 可能优先使用它，请确保与 `OALINK_API_KEY` 一致，或清空其中一个。

### 1. 启动代理（手动方式）

PowerShell：

```powershell
$env:OPENAI_BASE_URL = "https://api.deepseek.com/v1"
$env:OPENAI_API_KEY  = "sk-你的上游密钥"
$env:OPENAI_MODEL    = "deepseek-chat"
$env:OALINK_API_KEY  = "local-token"   # 可选，但推荐设置

node oalink.mjs
```

bash / zsh：

```bash
export OPENAI_BASE_URL="https://api.deepseek.com/v1"
export OPENAI_API_KEY="sk-你的上游密钥"
export OPENAI_MODEL="deepseek-chat"
export OALINK_API_KEY="local-token"

node oalink.mjs
```

推荐用 `.env` 文件保存配置（Node 20.6+ 原生支持，无需 dotenv）。**`.env` 已被 `.gitignore` 忽略，不会提交到仓库；请只把密钥写在这里，不要把真实密钥写进 `.env.example` 或 README。**

```powershell
Copy-Item .env.example .env
# 编辑 .env，填入真实的上游地址、API Key 和模型名
node --env-file=.env oalink.mjs
```

Linux / macOS 同样：`cp .env.example .env` 后 `node --env-file=.env oalink.mjs`。

Docker（Linux 服务器常见部署方式）：

```bash
cp .env.example .env   # 编辑 .env
docker compose up -d --build
docker compose logs -f         # 查看日志
curl http://127.0.0.1:8787/healthz
```

`compose.yaml` 只把端口映射到宿主机的 `127.0.0.1:8787`，容器内监听 `0.0.0.0`，配置通过 `env_file: .env` 在运行时注入，镜像中不含任何密钥。

### Windows 常驻运行（可选）

`run-oalink.ps1` 用于让计划任务在后台启动 OALink，并把日志写到 `logs\oalink.out.log` 和 `logs\oalink.err.log`。日志在每次启动时重写。

注册开机自动启动的任务（以 `SYSTEM` 身份在系统启动时运行，无需登录；PowerShell 需以管理员身份执行）：

```powershell
$root = 'C:\Users\Administrator\Desktop\OALink'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\run-oalink.ps1`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'OALink' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
```

之后可以这样管理：

```powershell
Start-ScheduledTask -TaskName 'OALink'   # 立即启动
Get-ScheduledTask -TaskName 'OALink'     # 查看状态
Stop-ScheduledTask -TaskName 'OALink'    # 停止外层脚本（node 子进程可能残留）
```

注册开机启动并每分钟运行一次的健康检查任务（看门狗），OALink 未运行或 `/healthz` 连续失败时自动重启：

```powershell
$root = 'C:\Users\Administrator\Desktop\OALink'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\watchdog-oalink.ps1`"" -WorkingDirectory $root
$atBoot = New-ScheduledTaskTrigger -AtStartup
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'OALink-Watchdog' -Action $action -Trigger @($atBoot, $repeat) -Principal $principal -Settings $settings -Force
```

看门狗只在需要重启或恢复失败时写日志 `logs\watchdog.log`；正常时静默退出。两个任务均以 `SYSTEM` 运行，因此开机后无需登录即可提供 `127.0.0.1:8787` 服务。

### Linux 常驻运行（systemd，可选）

`oalink.service` 是 systemd 单元，配置从项目目录下的 `.env` 读取，崩溃后会自动重启（`Restart=on-failure`）。在项目目录执行：

```bash
sudo sed "s|/opt/oalink|$PWD|g; s|/usr/bin/node|$(command -v node)|g" oalink.service > /etc/systemd/system/oalink.service
sudo systemctl daemon-reload
sudo systemctl enable --now oalink
```

管理命令：

```bash
systemctl status oalink        # 查看状态
journalctl -u oalink -f        # 查看日志
sudo systemctl restart oalink  # 重启
```

### macOS 常驻运行（launchd，可选）

`com.oalink.proxy.plist` 是 launchd 用户代理，登录后自动启动并在退出后重新拉起，日志写入 `logs/oalink.*.log`。在项目目录执行：

```bash
mkdir -p ~/Library/LaunchAgents logs
sed "s|/opt/oalink|$PWD|g; s|/usr/local/bin/node|$(command -v node)|g" \
  com.oalink.proxy.plist > ~/Library/LaunchAgents/com.oalink.proxy.plist
launchctl load -w ~/Library/LaunchAgents/com.oalink.proxy.plist
```

管理命令：

```bash
launchctl list | grep com.oalink.proxy      # 查看状态
launchctl unload ~/Library/LaunchAgents/com.oalink.proxy.plist  # 停止
```

### 三大系统适配对照

OALink 本体 `oalink.mjs` 只使用 Node.js 标准能力（`node:http`、`fetch`、`node:crypto`），不含平台相关代码，Windows / Linux / macOS 均可直接运行；平台差异只体现在「常驻运行」的注册方式上。

| 系统 | 一键启动 | 手动启动 | 常驻运行 |
|---|---|---|---|
| Windows | `.\start-oalink.ps1` | `node --env-file=.env oalink.mjs` | 任务计划程序 `run-oalink.ps1` + 看门狗 `watchdog-oalink.ps1` |
| Linux | `./start-oalink.sh` | `node --env-file=.env oalink.mjs` | systemd `oalink.service`（或 Docker Compose） |
| macOS | `./start-oalink.sh` | `node --env-file=.env oalink.mjs` | launchd `com.oalink.proxy.plist` |

## 功能介绍

Claude Code 只认 Anthropic 协议，它发来的是 `POST /v1/messages`（Anthropic 格式）。OALink 把它翻译成 `POST /chat/completions`（OpenAI 格式）发给你配置的 OpenAI 兼容上游，再把上游返回的 OpenAI 响应翻译回 Anthropic 格式、以 Anthropic SSE 事件流的形式交给 Claude Code。所以对上游而言，OALink 让它「看起来像一个 Anthropic 接口」——典型用法就是把 **OpenCode（OpenCode Go / Zen）的 API 接口暴露给 Claude Code 使用**：在 `.env` 里填好 OpenCode 的 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_MODEL`（以及 `OALINK_SESSION_HEADER=x-opencode-session`），Claude Code 只需要指向本机 OALink 即可，无需关心上游是 OpenAI 兼容协议。

```text
Claude Code ── POST /v1/messages (Anthropic 格式) ──▶ OALink ── POST /chat/completions (OpenAI 格式) ──▶ 上游模型
             ◀── Anthropic 格式响应 / SSE 事件流 ────          ◀────── OpenAI 格式响应 ──────
```

- **给 Claude Code 当 Anthropic 接口用**：可以把 OpenCode（以及任意 OpenAI 兼容上游）的 API 暴露给 Claude Code，Claude Code 只需指向本机 OALink
- **零第三方依赖**：Node.js 20+，只有一个运行文件 `oalink.mjs`
- **流式优先**：完整转换 Anthropic SSE 事件，文本增量实时转发
- **基础工具调用**：`tool_use` / `tool_result` / `tool_calls` 往返，支持并行工具调用与分片参数
- **单一上游模型**：所有 Claude 模型名统一覆盖成 `OPENAI_MODEL`
- **面向兼容服务**：容忍常见 SSE 差异，`stream_options` 被拒绝时自动去掉并重试一次

## 文件

| 文件 | 说明 |
|---|---|
| `oalink.mjs` | 全部实现；部署只需要这一个文件 |
| `oalink.test.mjs` | `node:test` 测试，无第三方依赖 |
| `start-oalink.ps1` / `start-oalink.sh` | 一键启动脚本：检查 Node、后台启动、等待健康检查（Windows / Linux·macOS） |
| `oalink.service` | Linux systemd 常驻服务单元 |
| `com.oalink.proxy.plist` | macOS launchd 常驻代理配置 |
| `run-oalink.ps1` | Windows 任务计划程序使用的隐藏启动脚本，把日志写入 `logs/` |
| `watchdog-oalink.ps1` | Windows 看门狗脚本：探测 `/healthz`，OALink 未运行或无响应时自动重启任务 |
| `Dockerfile` / `compose.yaml` / `.dockerignore` | 容器化部署：镜像只包含 `oalink.mjs`，配置在运行时注入 |
| `.env.example` | 环境变量示例（复制为 `.env` 后填写自己的密钥） |
| `.gitattributes` | 保证 `.sh` / `.service` / `.plist` 在所有平台都是 LF 换行，`.ps1` 为 CRLF |
| `.gitignore` | 防止 `.env`、密钥、日志等本地敏感信息被提交 |
| `LICENSE` | MIT 许可证 |
| `README.md` / `README.en.md` | 中文 / 英文文档 |

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `OPENAI_MODEL` | 是 | — | 唯一的上游模型名；缺失时启动直接失败 |
| `OPENAI_BASE_URL` | 否 | `https://api.openai.com/v1` | 上游地址前缀，OALink 会在后面拼接 `/chat/completions`；如果已经以 `/chat/completions` 结尾则原样使用 |
| `OPENAI_API_KEY` | 否 | 空 | 上游密钥；为空时不发送 `Authorization` 头（适合 Ollama、本地 vLLM） |
| `OALINK_HOST` | 否 | `127.0.0.1` | 监听地址 |
| `OALINK_PORT` | 否 | `8787` | 监听端口 |
| `OALINK_API_KEY` | 否 | 空 | 客户端访问令牌；设置后校验 `x-api-key` 或 `Authorization: Bearer` |
| `OALINK_MAX_TOKENS_FIELD` | 否 | `max_tokens` | 可选 `max_tokens` 或 `max_completion_tokens` |
| `OALINK_STREAM_USAGE` | 否 | `true` | 流式请求是否发送 `stream_options: {include_usage: true}` |
| `OALINK_SESSION_HEADER` | 否 | 空 | 需要会话粘性时发往上游的请求头名称，例如 OpenCode Go 需要 `x-opencode-session`；留空则不发送 |
| `OALINK_CONNECT_TIMEOUT_MS` | 否 | `60000` | 等待上游**响应头**的超时时间，不影响长文本生成 |

### 常见兼容上游配置示例

以下只是启动示例，模型名与可用性以服务商当前文档为准。OALink 不包含厂商专用适配器。

**DeepSeek**

```bash
OPENAI_BASE_URL=https://api.deepseek.com/v1
OPENAI_MODEL=deepseek-chat
```

**通义千问（DashScope 兼容模式）**

```bash
OPENAI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
OPENAI_MODEL=qwen-plus
```

**OpenRouter**

```bash
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_MODEL=deepseek/deepseek-chat
```

**OpenCode Go / Zen**

```bash
OPENAI_BASE_URL=https://opencode.ai/zen/go/v1
OPENAI_MODEL=deepseek-v4.1-flash
OALINK_SESSION_HEADER=x-opencode-session
```

OpenCode Go 要求请求携带会话粘性头 `x-opencode-session`。设置 `OALINK_SESSION_HEADER=x-opencode-session` 后，OALink 会按以下优先级生成并发送会话 ID：

1. 客户端请求头 `x-opencode-session`
2. Claude Code 会话头 `x-claude-code-session-id`
3. `metadata.user_id` 中的 JSON `session_id`
4. 其他非空的 `metadata.user_id`：哈希成稳定的 `oalink-...` ID
5. 都没有时生成随机 ID

对于普通上游，留空该变量即可，不会发送额外的请求头。

**vLLM**

```bash
OPENAI_BASE_URL=http://127.0.0.1:8000/v1
OPENAI_API_KEY=
OPENAI_MODEL=你的本地模型名或路径
```

**Ollama**

```bash
OPENAI_BASE_URL=http://127.0.0.1:11434/v1
OPENAI_API_KEY=
OPENAI_MODEL=qwen2.5-coder:7b
```

> 上游模型必须支持 OpenAI Chat Completions 协议、`system` 角色，以及你需要的 function/tool calling 能力。Claude Code 重度依赖本地工具调用；不支持工具的模型仍可聊天，但无法正常驱动 Claude Code 的工具链。

## 已支持的接口

| 方法与路径 | 说明 |
|---|---|
| `POST /v1/messages` | Anthropic Messages；支持 `?beta=true` 等查询参数（忽略） |
| `POST /v1/messages/count_tokens` | 本地估算并返回 `{"input_tokens": N}`，不请求上游 |
| `GET /healthz` | 健康检查，不需要鉴权 |

其他路径返回 Anthropic 风格的 404 错误。

## 协议转换

### 请求：Anthropic → OpenAI

| Anthropic | OpenAI |
|---|---|
| `model` | 始终替换为 `OPENAI_MODEL` |
| `system` 字符串或 text 块数组 | 首条 `role: "system"` 消息，多块用 `\n\n` 连接 |
| `messages[].content` 字符串 | 原样作为消息内容 |
| user 文本块 | 合并为消息文本 |
| user 图片块（base64 或 URL） | `image_url` 内容分片（需要上游视觉模型支持） |
| assistant 文本 + `tool_use` | `content` + `tool_calls[]`，`arguments = JSON.stringify(input)` |
| user 中的 `tool_result` | `role: "tool"` 消息，`tool_call_id = tool_use_id` |
| `tool_result.is_error: true` | 文本前加 `Error: ` |
| 相邻的 user 消息 | 合并为一条 user 消息 |
| `tools[{name, description, input_schema}]` | `tools[{type:"function", function:{name, description, parameters}}]` |
| `tool_choice: auto` | `"auto"` |
| `tool_choice: any` | `"required"` |
| `tool_choice: none` | `"none"` |
| `tool_choice: {type:"tool", name}` | `{type:"function", function:{name}}` |
| `tool_choice.disable_parallel_tool_use: true` | `parallel_tool_calls: false` |
| `max_tokens` | `max_tokens`，或按配置使用 `max_completion_tokens` |
| `temperature` / `top_p` | 原样透传 |
| `stop_sequences` | `stop` 数组 |
| `messages` 中 `role: "user"` / `"assistant"` / `"system"` | 对应的 OpenAI 消息角色 |
| `messages` 中的 `system` 文本块（Claude Code 2.1.355+ 会发送） | 保持原位置转换为 `role: "system"` 消息 |
| `metadata.user_id` | `user` |
| `stream: true` | `stream: true`，并按配置附 `stream_options.include_usage` |
| `thinking` / `top_k` / `service_tier` / `cache_control` | 忽略 |
| 内置 server tools（如 `web_search_20250305`） | 跳过并记录警告 |

`tool_result` 有一个顺序细节：Anthropic 把它混在 user 消息的内容块里，而 OpenAI 要求 `tool` 消息紧跟带 `tool_calls` 的 assistant 消息。OALink 会把同一条 user 消息里的所有 `tool_result` 先展开为连续的 `tool` 消息，剩余用户文本再作为下一条 `user` 消息。

### 响应：OpenAI → Anthropic

- `message.content` → `text` block；兼容内容分片数组和 `refusal` 字段。
- `tool_calls`（以及旧式 `function_call`）→ `tool_use` block。
- 工具参数必须是 JSON 对象；空串、非法 JSON、数组等回退为 `{}` 并记录警告，不会让整个请求失败。
- 只要产生了工具调用块，`stop_reason` 一律为 `tool_use`，即使上游错误地返回了 `stop`。
- `finish_reason` 映射：
  - `stop` → `end_turn`
  - `length` / `max_tokens` → `max_tokens`
  - `content_filter` → `refusal`
  - 出现工具调用 → `tool_use`
- usage：`prompt_tokens → input_tokens`，`completion_tokens → output_tokens`；也容忍少数服务使用的 `input_tokens` / `output_tokens`。
- 上游完全没有 usage 时，输入和输出 token 使用本地估算。

## 流式行为

### 事件顺序

`POST /v1/messages` 且 `stream: true` 时返回 `text/event-stream`：

1. `message_start`
2. 文本块：`content_block_start` → 若干 `content_block_delta`（`text_delta`）→ `content_block_stop`
3. 工具块：每个调用一个 `content_block_start`（`tool_use`）→ 一个 `content_block_delta`（`input_json_delta`，内容为完整 JSON）→ `content_block_stop`
4. `message_delta`（`stop_reason` + usage）
5. `message_stop`

**工具参数不会逐 token 流式输出**：OALink 按 OpenAI 的 `index` 缓冲 `id`、`name` 和 `arguments` 分片，等上游结束后再依次发出完整的 `tool_use` block。这样能可靠处理：

- 函数名或参数被拆到多个 chunk
- 多个并行工具调用交错到达
- 某些兼容服务在每个 chunk 重复发送函数名
- 工具调用一次性返回完整参数

文本内容仍然是实时转发的。这个取舍对 Claude Code 影响很小，因为工具参数本来就要完整后才能执行。

### usage 的近似处理

OpenAI 只在流末尾提供 usage，而 Anthropic 在开头的 `message_start` 就要求 `input_tokens`。因此：

- `message_start` 中的 `input_tokens` 是本地估算值；
- 末尾 `message_delta` 携带上游返回的真实 input/output tokens（上游不返回时使用估算值）；
- `/v1/messages/count_tokens` 使用同一套估算器。

估算规则很轻量：ASCII 约 4 字符/token，非 ASCII（中文等）约 1 字符/token，另加消息、工具结构和图片的固定开销。它不保证精确，只用于上下文管理兜底，不要把返回值当作计费依据。

### stream_options 自动回退

默认流式请求会附带 `stream_options: {include_usage: true}`。如果上游在尚未输出任何内容时返回 HTTP 400 或 422，OALink 会去掉该字段重试一次；成功后用量改由估算补齐。可通过 `OALINK_STREAM_USAGE=false` 直接关闭该字段。

### 上游忽略 `stream: true`

少数兼容服务会忽略 `stream` 字段并直接返回普通 JSON 完成结果。OALink 会把这份 JSON 合成为合法的 Anthropic SSE 事件序列返回给客户端。

### 错误和取消

- 上游返回非 2xx：映射为 Anthropic 错误 JSON，保留 HTTP 状态码，并透传 `Retry-After` 头。
  - 400 → `invalid_request_error`
  - 401 → `authentication_error`
  - 403 → `permission_error`
  - 404 → `not_found_error`
  - 413 → `request_too_large`
  - 429 → `rate_limit_error`
  - 529 → `overloaded_error`
  - 其他 5xx → `api_error`
- 流开始前出错：返回普通 JSON 错误。
- 流开始后上游中断或返回错误 chunk：发送 SSE `event: error`，随后关闭响应。
- 客户端断开（例如在 Claude Code 中按 Esc）：OALink 中止上游 `fetch`，避免上游继续生成。

错误响应格式：

```json
{
  "type": "error",
  "error": {
    "type": "api_error",
    "message": "上游 502: ..."
  }
}
```

## 本地鉴权和日志

- 默认只监听 `127.0.0.1`。
- 设置 `OALINK_API_KEY` 后，客户端必须发送 `x-api-key: <key>` 或 `Authorization: Bearer <key>`。
- 监听非回环地址且未设置 `OALINK_API_KEY` 时，启动日志会打印警告。生产环境请务必设置令牌。
- 每个请求只记录一行摘要：状态、流/非流、模型、token 数、耗时；**不记录提示词、工具参数、响应正文和密钥**。
- 请求体上限为 32 MiB。

### 仓库与密钥安全

- 真实的 `OPENAI_API_KEY`、`OALINK_API_KEY` 只写在本地 `.env` 中；`.gitignore` 已忽略 `.env`、`.env.*`（保留 `.env.example`）、`*.key` / `*.pem` 等证书私钥，以及名称含 key / secret / token / credential 的文件。
- 提交前可用 `git status` 和 `git check-ignore -v .env` 确认 `.env` 未被跟踪；如果不小心提交过密钥，立即在服务商处吊销并重新生成。
- 日志中不记录密钥和请求正文，`logs/` 目录同样已被忽略。

## 运行测试

```bash
node --test oalink.test.mjs
```

测试覆盖：

- 配置校验
- Anthropic ↔ OpenAI 请求/响应/工具调用/图片转换
- SSE 解析（字节分片、CRLF、注释、多行 data、缺少 `[DONE]`）
- 流式状态机（文本、并行工具、分片参数、非法参数、refusal、usage 兜底）
- HTTP 端到端：鉴权、非流式、流式、完整两轮工具调用、`stream_options` 回退、上游返回 JSON 的兼容、429 错误、流中断、客户端取消、上游不可达、`count_tokens`、`healthz`

## 已知限制

- **单一模型**：不支持模型池和按模型路由；所有请求使用 `OPENAI_MODEL`。
- **不调整上下文窗口**：Claude Code 会根据它认为的 Claude 模型上下文长度决定何时压缩对话。如果上游模型上下文更小，请自行通过 Claude Code 配置或更早压缩来规避超限。
- **不转换推理内容**：`thinking` 参数被忽略，历史 `thinking` / `redacted_thinking` 块被丢弃，上游的 `reasoning_content` 也不会回传。使用推理模型时只保留最终文本和工具调用。
- **工具参数不流式增量**：完整的工具参数在流末尾一次性发出（见上文）。
- **`stop_sequence` 不区分**：OpenAI 不返回命中了哪个停止词，`stop` 一律映射为 `end_turn`。
- **不完整支持多模态和文档**：独立的用户图片块会转成 `image_url`；`document`、`search_result` 以及 `tool_result` 中的图片会变成占位文本。PDF/文档输入不支持。
- **上游能力要求**：上游需要接受 `system` 消息和标准 `tools`/`tool_choice` 字段。有些兼容服务不接受 `tool_choice: "required"`（来自 Anthropic 的 `any`）或 `parallel_tool_calls`，OALink 不会自动改写这些参数；遇到时把 Claude Code 或请求里的工具选择改成 `auto`，或等待后续版本。
- **仅修复 `stream_options`**：除该字段外，不对 400/422 做参数降级重试；不做网络错误重试。
- **`count_tokens` 是估算**：不调用上游 tokenizer，也不访问上游接口。
- **不读取系统 HTTP 代理环境变量**：Node 原生 `fetch` 默认不走 `HTTP_PROXY`/`HTTPS_PROXY`；需要网络层代理时请在操作系统或容器层配置。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
