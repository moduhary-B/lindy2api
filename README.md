# Lindy2API

OpenAI-compatible shim for Lindy.ai's internal chat APIs.

It exposes:

```http
GET  /v1/models
POST /v1/chat/completions
```

It also supports OpenAI-style `tools` / `tool_calls` through a prompt adapter. Lindy does not have native OpenAI tool calling, so Lindy2API asks Lindy for strict JSON and converts that into OpenAI-compatible tool calls for clients such as OpenCode.

The current MVP uses:

- GraphQL `createTaskFromUserMessage` to create a Lindy task from the OpenAI messages.
- GraphQL `requestWsAuthToken` to authenticate the websocket.
- SocketCluster `sub-task$$<subTaskId>` events to collect `TaskEventMessageSent`, `streamEventText`, and completion status.

## Setup

Copy `.env.example` to `.env` and fill at least:

```env
LINDY_COOKIE=lsid=...
```

`LINDY_WORKSPACE_URL` is not a chat id. It only selects the Lindy workspace/account, for example `gregs-workspace-36` from a URL like `https://chat.lindy.ai/gregs-workspace-36/lindy/...`. If omitted, the server tries to use the first workspace from the browser session.

If `LINDY_AGENT_DEFINITION_ID` is omitted, the server tries to discover the Lindy Assistant managed agent from `HomeLayoutQuery`.

Start:

```bash
node src/server.js
```

The startup log prints the active port and available models. Change the port in `.env`:

```env
PORT=3000
```

Use with an OpenAI-compatible client:

```text
Base URL: http://localhost:3000/v1
API key: anything, unless LINDY2API_KEY is set
Model: auto or one of the Lindy model ids from /v1/models
```

## Notes

This project depends on browser session credentials. Do not commit `.env`, cookies, websocket JWTs, HAR files, identity IDs, or captured request headers.

Lindy2API keeps session affinity for clients such as OpenCode. It maps a client session to a Lindy `subTaskId`, saves that mapping in `.lindy2api-state.json`, and reuses the same Lindy chat after proxy or computer restarts.

Session keys are detected in this order:

- Headers: `X-Session-ID`, `X-OpenCode-Session-ID`, `Session_id`, `Session-ID`, `X-Amp-Thread-Id`, `X-Client-Request-Id`
- Body fields: `metadata.user_id`, `metadata.session_id`, `metadata.conversation_id`, `metadata.thread_id`, `session_id`, `conversation_id`, `thread_id`
- Fallback: hash of the first real user message

The state file stores hashes and Lindy task ids, not prompt text. Starting a new chat in OpenCode or another client does not require a pre-created Lindy chat; the first request creates one automatically.

For coding clients, `LINDY_INCLUDE_SYSTEM_MESSAGES=false` is the recommended default. OpenCode can send a very large system/developer prompt; forwarding that into Lindy as plain text can make Lindy answer about triggers or setup instead of the actual user task.

## Tool Calling

When the client sends `tools`, Lindy2API switches into tool adapter mode:

```text
OpenCode tools -> Lindy JSON decision -> OpenAI tool_calls -> OpenCode executes
```

This enables file reads/writes and commands through OpenCode's own local tools. It is not native Lindy tool calling, so complex tool planning may be less reliable than with models that were trained for OpenAI/Anthropic tool use.

The tool prompt intentionally stays small. Lindy2API sends compact tool
signatures such as `read(filePath*, offset, limit)` instead of forwarding the
client's full tool documentation. For extra guidance, publish
`docs/opencode-tools.md` to GitHub and set:

```env
LINDY_TOOL_DOCS_URL=https://raw.githubusercontent.com/YOUR_NAME/lindy2api/main/docs/opencode-tools.md
```

When configured, Lindy can call `webfetch` on that URL if it is unsure how to
format a tool call. Simple tasks should still use the compact signatures
directly.
