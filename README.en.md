# OALink

[简体中文](README.md) | **English**

A lightweight protocol-conversion proxy: **turns any OpenAI Chat Completions API into an Anthropic Messages API** for Claude Code. Zero third-party dependencies, Node.js 20+, single runtime file `oalink.mjs`.

## Quick Start

Requires Node.js 20+.

### One-click start (recommended)

Run the script for your platform from the project directory:

```powershell
# Windows (PowerShell)
.\start-oalink.ps1
```

```bash
# Linux / macOS
./start-oalink.sh
```

The script creates `.env` from `.env.example` on first run and opens/prompts you to edit it; checks the Node.js version; starts `node --env-file=.env oalink.mjs` in the background with logs in `logs/`; waits for `/healthz` and prints the service address; if OALink is already running it just says so and does not start a second copy.

> If PowerShell's execution policy blocks local `.ps1` files, run `powershell -ExecutionPolicy Bypass -File .\start-oalink.ps1`.

On success you will see:

```text
[oalink] v1.0.0 已启动: http://127.0.0.1:8787
[oalink] 上游: https://api.deepseek.com/v1/chat/completions  模型: deepseek-chat
```

Check the service:

```bash
curl http://127.0.0.1:8787/healthz
# {"status":"ok"}
```

### Point Claude Code at the proxy

PowerShell:

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_AUTH_TOKEN = "local-token"   # must match OALINK_API_KEY
claude
```

bash / zsh:

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="local-token"
claude
```

Notes:

- `ANTHROPIC_AUTH_TOKEN` is sent as `Authorization: Bearer`; when Claude Code uses `ANTHROPIC_API_KEY` it sends `x-api-key`. OALink accepts both.
- You do not need to set `ANTHROPIC_MODEL`. Whatever model name Claude Code sends, OALink requests upstream with `OPENAI_MODEL`; the response still echoes the model name requested by the client.
- Claude Code's background/small-model tasks use the same single upstream model.
- If `ANTHROPIC_API_KEY` is also set, Claude Code may prefer it; make sure it matches `OALINK_API_KEY` or clear one of them.

### 1. Start the proxy (manual)

PowerShell:

```powershell
$env:OPENAI_BASE_URL = "https://api.deepseek.com/v1"
$env:OPENAI_API_KEY  = "sk-your-upstream-key"
$env:OPENAI_MODEL    = "deepseek-chat"
$env:OALINK_API_KEY  = "local-token"   # optional, but recommended

node oalink.mjs
```

bash / zsh:

```bash
export OPENAI_BASE_URL="https://api.deepseek.com/v1"
export OPENAI_API_KEY="sk-your-upstream-key"
export OPENAI_MODEL="deepseek-chat"
export OALINK_API_KEY="local-token"

node oalink.mjs
```

Using a `.env` file is recommended (native in Node 20.6+, no dotenv needed). **`.env` is ignored by `.gitignore` and never committed; put real keys only there, never in `.env.example` or the README.**

```powershell
Copy-Item .env.example .env
# Edit .env and fill in the real upstream URL, API key and model name
node --env-file=.env oalink.mjs
```

On Linux / macOS: `cp .env.example .env`, then `node --env-file=.env oalink.mjs`.

Docker (common on Linux servers):

```bash
cp .env.example .env   # edit .env
docker compose up -d --build
docker compose logs -f         # view logs
curl http://127.0.0.1:8787/healthz
```

`compose.yaml` maps the port only to `127.0.0.1:8787` on the host; the container listens on `0.0.0.0`; configuration is injected at runtime via `env_file: .env`, so the image contains no secrets.

### Windows background service (optional)

`run-oalink.ps1` lets Task Scheduler start OALink in the background and writes logs to `logs\oalink.out.log` and `logs\oalink.err.log`. Logs are overwritten on each start.

Register a task that starts at boot (runs as `SYSTEM`, no login required; run PowerShell as Administrator):

```powershell
$root = 'C:\Users\Administrator\Desktop\OALink'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\run-oalink.ps1`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'OALink' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
```

Manage it afterwards:

```powershell
Start-ScheduledTask -TaskName 'OALink'   # start now
Get-ScheduledTask -TaskName 'OALink'     # check state
Stop-ScheduledTask -TaskName 'OALink'    # stops the wrapper (the node child may remain)
```

Register a watchdog task that runs at boot and every minute, restarting OALink when it is not running or `/healthz` keeps failing:

```powershell
$root = 'C:\Users\Administrator\Desktop\OALink'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\watchdog-oalink.ps1`"" -WorkingDirectory $root
$atBoot = New-ScheduledTaskTrigger -AtStartup
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName 'OALink-Watchdog' -Action $action -Trigger @($atBoot, $repeat) -Principal $principal -Settings $settings -Force
```

The watchdog only writes to `logs\watchdog.log` when it restarts OALink or fails to recover; it exits silently when healthy. Both tasks run as `SYSTEM`, so `127.0.0.1:8787` is available after boot without logging in.

### Linux background service (systemd, optional)

`oalink.service` is a systemd unit that reads configuration from `.env` in the project directory and restarts on failure (`Restart=on-failure`). Run from the project directory:

```bash
sudo sed "s|/opt/oalink|$PWD|g; s|/usr/bin/node|$(command -v node)|g" oalink.service > /etc/systemd/system/oalink.service
sudo systemctl daemon-reload
sudo systemctl enable --now oalink
```

Managing it:

```bash
systemctl status oalink        # status
journalctl -u oalink -f        # logs
sudo systemctl restart oalink  # restart
```

### macOS background service (launchd, optional)

`com.oalink.proxy.plist` is a launchd user agent: it starts at login and is relaunched if it exits, with logs in `logs/oalink.*.log`. Run from the project directory:

```bash
mkdir -p ~/Library/LaunchAgents logs
sed "s|/opt/oalink|$PWD|g; s|/usr/local/bin/node|$(command -v node)|g" \
  com.oalink.proxy.plist > ~/Library/LaunchAgents/com.oalink.proxy.plist
launchctl load -w ~/Library/LaunchAgents/com.oalink.proxy.plist
```

Managing it:

```bash
launchctl list | grep com.oalink.proxy      # status
launchctl unload ~/Library/LaunchAgents/com.oalink.proxy.plist  # stop
```

### Platform support at a glance

`oalink.mjs` itself only uses standard Node.js APIs (`node:http`, `fetch`, `node:crypto`) with no platform-specific code, so it runs directly on Windows, Linux and macOS; the only platform difference is how the background service is registered.

| OS | One-click start | Manual start | Background service |
|---|---|---|---|
| Windows | `.\start-oalink.ps1` | `node --env-file=.env oalink.mjs` | Task Scheduler `run-oalink.ps1` + watchdog `watchdog-oalink.ps1` |
| Linux | `./start-oalink.sh` | `node --env-file=.env oalink.mjs` | systemd `oalink.service` (or Docker Compose) |
| macOS | `./start-oalink.sh` | `node --env-file=.env oalink.mjs` | launchd `com.oalink.proxy.plist` |

## Features

Claude Code only speaks the Anthropic protocol: it sends `POST /v1/messages` (Anthropic format). OALink translates it into `POST /chat/completions` (OpenAI format) for the OpenAI-compatible upstream you configured, then translates the upstream's OpenAI response back into Anthropic format and hands it to Claude Code as an Anthropic SSE event stream. So from the upstream's point of view, OALink makes it "look like an Anthropic endpoint" — the typical use case is **exposing the OpenCode (OpenCode Go / Zen) API to Claude Code**: put OpenCode's `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL` (and `OALINK_SESSION_HEADER=x-opencode-session`) in `.env`, point Claude Code at the local OALink, and you never have to care that the upstream speaks OpenAI's protocol.

```text
Claude Code ── POST /v1/messages (Anthropic) ──▶ OALink ── POST /chat/completions (OpenAI) ──▶ upstream model
             ◀── Anthropic response / SSE events ──        ◀─────── OpenAI response ────────
```

- **An Anthropic endpoint for Claude Code**: expose the OpenCode API (or any OpenAI-compatible upstream) to Claude Code; Claude Code only needs to point at the local OALink
- **Zero dependencies**: Node.js 20+, a single runtime file `oalink.mjs`
- **Streaming first**: converts the full Anthropic SSE event sequence; text deltas are forwarded in real time
- **Tool calling**: `tool_use` / `tool_result` / `tool_calls` round trips, including parallel tool calls and chunked arguments
- **Single upstream model**: every Claude model name is overridden with `OPENAI_MODEL`
- **Built for compatible services**: tolerates common SSE differences; if `stream_options` is rejected it removes it and retries once

## Files

| File | Description |
|---|---|
| `oalink.mjs` | The entire implementation; the only file needed for deployment |
| `oalink.test.mjs` | `node:test` tests, no third-party dependencies |
| `start-oalink.ps1` / `start-oalink.sh` | One-click start scripts: check Node, start in background, wait for health check (Windows / Linux·macOS) |
| `oalink.service` | Linux systemd service unit |
| `com.oalink.proxy.plist` | macOS launchd agent configuration |
| `run-oalink.ps1` | Hidden launcher used by Windows Task Scheduler; writes logs to `logs/` |
| `watchdog-oalink.ps1` | Windows watchdog: probes `/healthz` and restarts the OALink task when it is not running or unresponsive |
| `Dockerfile` / `compose.yaml` / `.dockerignore` | Container deployment: the image contains only `oalink.mjs`; configuration is injected at runtime |
| `.env.example` | Example environment variables (copy to `.env` and fill in your own keys) |
| `.gitattributes` | Keeps `.sh` / `.service` / `.plist` LF on every platform and `.ps1` CRLF |
| `.gitignore` | Keeps `.env`, keys, logs and other local secrets out of the repository |
| `LICENSE` | MIT License |
| `README.md` / `README.en.md` | Chinese / English documentation |

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `OPENAI_MODEL` | Yes | — | The single upstream model name; startup fails if missing |
| `OPENAI_BASE_URL` | No | `https://api.openai.com/v1` | Upstream URL prefix; OALink appends `/chat/completions`. Used as-is if it already ends with `/chat/completions` |
| `OPENAI_API_KEY` | No | empty | Upstream key; when empty no `Authorization` header is sent (good for Ollama, local vLLM) |
| `OALINK_HOST` | No | `127.0.0.1` | Listen address |
| `OALINK_PORT` | No | `8787` | Listen port |
| `OALINK_API_KEY` | No | empty | Client access token; when set, `x-api-key` or `Authorization: Bearer` is checked |
| `OALINK_MAX_TOKENS_FIELD` | No | `max_tokens` | Either `max_tokens` or `max_completion_tokens` |
| `OALINK_STREAM_USAGE` | No | `true` | Whether streaming requests send `stream_options: {include_usage: true}` |
| `OALINK_SESSION_HEADER` | No | empty | Header name sent upstream for session stickiness, e.g. OpenCode Go needs `x-opencode-session`; empty means not sent |
| `OALINK_CONNECT_TIMEOUT_MS` | No | `60000` | Timeout for waiting on upstream **response headers**; does not affect long generation |

### Example upstream configurations

These are starting examples only; model names and availability depend on each provider's current docs. OALink has no vendor-specific adapters.

**DeepSeek**

```bash
OPENAI_BASE_URL=https://api.deepseek.com/v1
OPENAI_MODEL=deepseek-chat
```

**Qwen (DashScope compatible mode)**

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

OpenCode Go requires the session-stickiness header `x-opencode-session`. With `OALINK_SESSION_HEADER=x-opencode-session`, OALink generates and sends a session ID in this priority order:

1. Client request header `x-opencode-session`
2. Claude Code session header `x-claude-code-session-id`
3. JSON `session_id` inside `metadata.user_id`
4. Any other non-empty `metadata.user_id`: hashed into a stable `oalink-...` ID
5. Otherwise a random ID

Leave this variable empty for ordinary upstreams; no extra header is sent.

**vLLM**

```bash
OPENAI_BASE_URL=http://127.0.0.1:8000/v1
OPENAI_API_KEY=
OPENAI_MODEL=your-local-model-name-or-path
```

**Ollama**

```bash
OPENAI_BASE_URL=http://127.0.0.1:11434/v1
OPENAI_API_KEY=
OPENAI_MODEL=qwen2.5-coder:7b
```

> The upstream model must support the OpenAI Chat Completions protocol, the `system` role, and the function/tool calling you need. Claude Code relies heavily on local tool calling; models without tool support can still chat, but cannot drive Claude Code's tool chain properly.

## Supported Endpoints

| Method & path | Description |
|---|---|
| `POST /v1/messages` | Anthropic Messages; query parameters such as `?beta=true` are accepted and ignored |
| `POST /v1/messages/count_tokens` | Estimated locally, returns `{"input_tokens": N}`; does not call the upstream |
| `GET /healthz` | Health check, no authentication required |

Any other path returns an Anthropic-style 404 error.

## Protocol Conversion

### Request: Anthropic → OpenAI

| Anthropic | OpenAI |
|---|---|
| `model` | Always replaced with `OPENAI_MODEL` |
| `system` string or array of text blocks | First `role: "system"` message; multiple blocks joined with `\n\n` |
| `messages[].content` string | Used as the message content as-is |
| user text blocks | Merged into the message text |
| user image blocks (base64 or URL) | `image_url` content parts (requires a vision-capable upstream) |
| assistant text + `tool_use` | `content` + `tool_calls[]`, `arguments = JSON.stringify(input)` |
| `tool_result` in a user message | `role: "tool"` message with `tool_call_id = tool_use_id` |
| `tool_result.is_error: true` | Prefixes the text with `Error: ` |
| Adjacent user messages | Merged into one user message |
| `tools[{name, description, input_schema}]` | `tools[{type:"function", function:{name, description, parameters}}]` |
| `tool_choice: auto` | `"auto"` |
| `tool_choice: any` | `"required"` |
| `tool_choice: none` | `"none"` |
| `tool_choice: {type:"tool", name}` | `{type:"function", function:{name}}` |
| `tool_choice.disable_parallel_tool_use: true` | `parallel_tool_calls: false` |
| `max_tokens` | `max_tokens`, or `max_completion_tokens` depending on config |
| `temperature` / `top_p` | Passed through as-is |
| `stop_sequences` | `stop` array |
| `role: "user"` / `"assistant"` / `"system"` in `messages` | Corresponding OpenAI message role |
| `system` text block inside `messages` (sent by Claude Code 2.1.355+) | Converted in place to a `role: "system"` message |
| `metadata.user_id` | `user` |
| `stream: true` | `stream: true`, plus `stream_options.include_usage` depending on config |
| `thinking` / `top_k` / `service_tier` / `cache_control` | Ignored |
| Built-in server tools (e.g. `web_search_20250305`) | Skipped with a warning in the log |

There is one ordering detail for `tool_result`: Anthropic mixes it into the content blocks of a user message, while OpenAI requires `tool` messages to directly follow the assistant message with `tool_calls`. OALink first expands all `tool_result` blocks of a user message into consecutive `tool` messages, then turns the remaining user text into the next `user` message.

### Response: OpenAI → Anthropic

- `message.content` → `text` block; handles content-part arrays and the `refusal` field.
- `tool_calls` (and legacy `function_call`) → `tool_use` blocks.
- Tool arguments must be a JSON object; an empty string, invalid JSON, arrays etc. fall back to `{}` with a warning instead of failing the whole request.
- As soon as any tool call block is produced, `stop_reason` is always `tool_use`, even if the upstream wrongly returned `stop`.
- `finish_reason` mapping:
  - `stop` → `end_turn`
  - `length` / `max_tokens` → `max_tokens`
  - `content_filter` → `refusal`
  - Tool calls present → `tool_use`
- usage: `prompt_tokens → input_tokens`, `completion_tokens → output_tokens`; also tolerates `input_tokens` / `output_tokens` used by a few services.
- If the upstream returns no usage at all, input and output tokens are estimated locally.

## Streaming Behavior

### Event order

For `POST /v1/messages` with `stream: true`, the response is `text/event-stream`:

1. `message_start`
2. Text block: `content_block_start` → several `content_block_delta` (`text_delta`) → `content_block_stop`
3. Tool blocks: for each call one `content_block_start` (`tool_use`) → one `content_block_delta` (`input_json_delta`, containing the full JSON) → `content_block_stop`
4. `message_delta` (`stop_reason` + usage)
5. `message_stop`

**Tool arguments are not streamed token by token**: OALink buffers `id`, `name` and `arguments` chunks by OpenAI `index` and emits the complete `tool_use` blocks one by one after the upstream finishes. This reliably handles:

- function names or arguments split across chunks
- several interleaved parallel tool calls
- compatible services that repeat the function name in every chunk
- tool calls returned with the full arguments at once

Text content is still forwarded in real time. The trade-off has little impact on Claude Code because tool arguments have to be complete before execution anyway.

### Approximate usage

OpenAI only provides usage at the end of the stream, while Anthropic requires `input_tokens` at the very beginning in `message_start`. Therefore:

- `input_tokens` in `message_start` is a local estimate;
- the final `message_delta` carries the real input/output tokens returned by the upstream (or estimates if the upstream returns none);
- `/v1/messages/count_tokens` uses the same estimator.

The estimate is simple: about 4 ASCII characters per token and about 1 non-ASCII character (e.g. Chinese) per token, plus fixed overhead for messages, tool definitions and images. It is not exact and only serves as a context-management fallback; do not use it for billing.

### stream_options fallback

Streaming requests include `stream_options: {include_usage: true}` by default. If the upstream returns HTTP 400 or 422 before outputting anything, OALink removes the field and retries once; usage then falls back to estimates. Set `OALINK_STREAM_USAGE=false` to disable the field entirely.

### Upstream ignores `stream: true`

A few compatible services ignore the `stream` field and return a plain JSON completion. OALink turns that JSON into a valid Anthropic SSE event sequence for the client.

### Errors and cancellation

- Upstream returns non-2xx: mapped to an Anthropic error JSON, keeping the HTTP status code and passing through the `Retry-After` header.
  - 400 → `invalid_request_error`
  - 401 → `authentication_error`
  - 403 → `permission_error`
  - 404 → `not_found_error`
  - 413 → `request_too_large`
  - 429 → `rate_limit_error`
  - 529 → `overloaded_error`
  - other 5xx → `api_error`
- Error before the stream starts: a plain JSON error is returned.
- Upstream disconnects or returns an error chunk after the stream starts: an SSE `event: error` is sent, then the response is closed.
- Client disconnects (e.g. pressing Esc in Claude Code): OALink aborts the upstream `fetch` so the upstream stops generating.

Error response format:

```json
{
  "type": "error",
  "error": {
    "type": "api_error",
    "message": "upstream 502: ..."
  }
}
```

## Local Authentication and Logging

- Listens on `127.0.0.1` by default.
- When `OALINK_API_KEY` is set, clients must send `x-api-key: <key>` or `Authorization: Bearer <key>`.
- If listening on a non-loopback address without `OALINK_API_KEY`, a warning is printed at startup. Always set a token in production.
- Each request logs a single summary line: status, stream/non-stream, model, token counts, duration; **prompts, tool arguments, response bodies and keys are never logged**.
- Request body limit is 32 MiB.

### Repository and key safety

- Real `OPENAI_API_KEY` / `OALINK_API_KEY` values belong only in the local `.env`; `.gitignore` ignores `.env`, `.env.*` (keeping `.env.example`), certificate/private-key files such as `*.key` / `*.pem`, and any file whose name contains key / secret / token / credential.
- Before committing, use `git status` and `git check-ignore -v .env` to confirm `.env` is untracked; if a key was ever committed, revoke and regenerate it at the provider immediately.
- Keys and request bodies are not logged, and `logs/` is ignored too.

## Running Tests

```bash
node --test oalink.test.mjs
```

Coverage:

- config validation
- Anthropic ↔ OpenAI request/response/tool-call/image conversion
- SSE parsing (byte-split chunks, CRLF, comments, multi-line data, missing `[DONE]`)
- streaming state machine (text, parallel tools, chunked arguments, invalid arguments, refusal, usage fallback)
- HTTP end-to-end: auth, non-streaming, streaming, a full two-round tool-call exchange, `stream_options` fallback, upstream returning plain JSON, 429 errors, stream interruption, client cancellation, unreachable upstream, `count_tokens`, `healthz`

## Known Limitations

- **Single model**: no model pool or per-model routing; every request uses `OPENAI_MODEL`.
- **Context window is not adjusted**: Claude Code decides when to compact the conversation based on what it believes the Claude model's context length is. If the upstream model has a smaller context, configure Claude Code accordingly or compact earlier.
- **No reasoning conversion**: the `thinking` parameter is ignored, historical `thinking` / `redacted_thinking` blocks are dropped, and upstream `reasoning_content` is not forwarded. With reasoning models only the final text and tool calls are kept.
- **Tool arguments are not streamed incrementally**: full arguments are emitted at the end of the stream (see above).
- **`stop_sequence` is not distinguished**: OpenAI does not report which stop word was hit, so `stop` always maps to `end_turn`.
- **Partial multimodal and document support**: standalone user image blocks become `image_url`; `document`, `search_result` and images inside `tool_result` become placeholder text. PDF/document input is not supported.
- **Upstream requirements**: the upstream must accept `system` messages and standard `tools`/`tool_choice`. Some compatible services reject `tool_choice: "required"` (from Anthropic `any`) or `parallel_tool_calls`; OALink does not rewrite these automatically — switch the tool choice in Claude Code or the request to `auto`, or wait for a later version.
- **Only `stream_options` is repaired**: no other parameter downgrade/retry on 400/422; no retries on network errors.
- **`count_tokens` is an estimate**: no upstream tokenizer is invoked and the upstream API is not called.
- **System HTTP proxy variables are not read**: Node's native `fetch` does not use `HTTP_PROXY`/`HTTPS_PROXY` by default; configure a proxy at the OS or container layer if needed.

## License

This project is licensed under the [MIT License](LICENSE).
