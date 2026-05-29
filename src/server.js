import http from "node:http";
import { getConfig } from "./env.js";
import { LindyClient } from "./lindy.js";
import {
  completionResponse,
  HttpError,
  modelListResponse,
  sanitizeClientContent,
  sseData,
  streamChunk,
} from "./openai.js";
import { hasToolRequest } from "./tool_adapter.js";

const config = getConfig();
const lindy = new LindyClient(config.lindy);
const colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
  red: "\x1b[31m",
};

const server = http.createServer(async (request, response) => {
  try {
    await route(request, response);
  } catch (error) {
    sendError(response, error);
  }
});

server.listen(config.port, () => {
  printStartupBanner();
  printStartupModels().catch((error) => {
    console.warn(
      `${colors.yellow}[startup] could not load Lindy models: ${error.message}${colors.reset}`,
    );
  });
});

async function route(request, response) {
  const url = new URL(request.url, `http://${request.headers.host}`);
  const startedAt = Date.now();
  const requestId = Math.random().toString(36).slice(2, 8);

  logRequestStart(requestId, request, url);

  if (request.method === "GET" && url.pathname === "/health") {
    return sendJson(response, 200, { ok: true }, requestId, startedAt);
  }

  if (url.pathname.startsWith("/v1/")) {
    authorize(request);
  }

  if (request.method === "GET" && url.pathname === "/v1/models") {
    const models = await lindy.listModels();
    return sendJson(response, 200, modelListResponse(models), requestId, startedAt);
  }

  if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
    return handleChatCompletions(request, response, requestId, startedAt);
  }

  sendJson(response, 404, {
    error: {
      message: "Not found",
      type: "invalid_request_error",
    },
  }, requestId, startedAt);
}

async function handleChatCompletions(request, response, requestId, startedAt) {
  const body = await readJson(request);
  const requestModel = body.model || config.lindy.defaultModel || "auto";
  const session = extractSession(request, body);
  const localTitle = maybeGenerateLocalTitle(body);
  const useToolAdapter = hasToolRequest(body);
  console.log(
    `${colors.cyan}[${requestId}] chat.completions model=${requestModel} stream=${Boolean(body.stream)} messages=${body.messages?.length ?? 0} tools=${body.tools?.length ?? 0} session=${session.source}:${session.hash.slice(0, 10)}${colors.reset}`,
  );

  if (localTitle) {
    console.log(`${colors.yellow}[${requestId}] local title-generation response${colors.reset}`);
    return sendLocalCompletion({
      response,
      requestId,
      startedAt,
      requestModel,
      stream: Boolean(body.stream),
      content: localTitle,
    });
  }

  if (body.stream) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let sentRole = false;
    let streamedContent = "";
    const writeToken = (token) => {
      streamedContent += token;
      if (!sentRole) {
        response.write(
          sseData({
            ...streamChunk({ requestModel }),
            choices: [
              {
                index: 0,
                delta: { role: "assistant" },
                finish_reason: null,
              },
            ],
          }),
        );
        sentRole = true;
      }

      response.write(sseData(streamChunk({ requestModel, content: token })));
    };

    const result = await lindy.completeChat({
      messages: body.messages,
      model: requestModel,
      session,
      tools: body.tools,
      toolChoice: body.tool_choice,
      streamToken: useToolAdapter ? undefined : writeToken,
    });

    if (result.toolCalls?.length) {
      writeToolCalls(response, requestModel, result.toolCalls);
    } else if (!streamedContent && result.content) {
      writeToken(result.content);
    }

    response.write(
      sseData(
        streamChunk({
          requestModel,
          finishReason: result.toolCalls?.length ? "tool_calls" : "stop",
        }),
      ),
    );
    response.write("data: [DONE]\n\n");
    response.end();
    logRequestEnd(requestId, 200, startedAt);
    return;
  }

  const result = await lindy.completeChat({
    messages: body.messages,
    model: requestModel,
    session,
    tools: body.tools,
    toolChoice: body.tool_choice,
  });

  sendJson(
    response,
    200,
    completionResponse({
      requestModel: result.model || requestModel,
      content: result.content,
      usage: result.usage,
      toolCalls: result.toolCalls,
    }),
    requestId,
    startedAt,
  );
}

function sendLocalCompletion({
  response,
  requestId,
  startedAt,
  requestModel,
  stream,
  content,
}) {
  if (stream) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.write(
      sseData({
        ...streamChunk({ requestModel }),
        choices: [
          {
            index: 0,
            delta: { role: "assistant" },
            finish_reason: null,
          },
        ],
      }),
    );
    response.write(sseData(streamChunk({ requestModel, content })));
    response.write(sseData(streamChunk({ requestModel, finishReason: "stop" })));
    response.write("data: [DONE]\n\n");
    response.end();
    logRequestEnd(requestId, 200, startedAt);
    return;
  }

  sendJson(
    response,
    200,
    completionResponse({
      requestModel,
      content,
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      },
    }),
    requestId,
    startedAt,
  );
}

function writeToolCalls(response, requestModel, toolCalls) {
  response.write(
    sseData({
      ...streamChunk({ requestModel }),
      choices: [
        {
          index: 0,
          delta: { role: "assistant" },
          finish_reason: null,
        },
      ],
    }),
  );

  toolCalls.forEach((toolCall, index) => {
    response.write(
      sseData({
        ...streamChunk({ requestModel }),
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: toolCall.id,
                  type: "function",
                  function: {
                    name: toolCall.function.name,
                    arguments: toolCall.function.arguments,
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
    );
  });
}

function maybeGenerateLocalTitle(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const titleMessage = messages.find((message) => {
    const text = compactContent(message?.content);
    return message?.role === "user" && isTitleGenerationRequest(text);
  });
  const text = compactContent(titleMessage?.content);

  if (!text) {
    return "";
  }

  const userLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !/^generate\s+/i.test(line) && !/^user:?$/i.test(line)) ||
    "Conversation";

  return makeTitle(userLine);
}

function isTitleGenerationRequest(text) {
  return /^generate\s+(a\s+)?(short\s+)?title\s+for\s+(this\s+)?(conversation|chat)\s*:/i.test(
    text,
  );
}

function makeTitle(text) {
  const cleaned = text
    .replace(/^USER:\s*/i, "")
    .replace(/[^\p{L}\p{N}\s.,!?-]/gu, "")
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 8);
  return words.join(" ") || "Conversation";
}

function extractSession(request, body) {
  const headers = request.headers;
  const candidates = [
    ["header:x-session-id", headers["x-session-id"]],
    ["header:x-opencode-session-id", headers["x-opencode-session-id"]],
    ["header:session_id", headers.session_id],
    ["header:session-id", headers["session-id"]],
    ["header:x-amp-thread-id", headers["x-amp-thread-id"]],
    ["header:x-client-request-id", headers["x-client-request-id"]],
    ["body:metadata.user_id", body?.metadata?.user_id],
    ["body:metadata.session_id", body?.metadata?.session_id],
    ["body:metadata.conversation_id", body?.metadata?.conversation_id],
    ["body:metadata.thread_id", body?.metadata?.thread_id],
    ["body:session_id", body?.session_id],
    ["body:conversation_id", body?.conversation_id],
    ["body:thread_id", body?.thread_id],
  ];

  for (const [source, value] of candidates) {
    const key = normalizeSessionValue(value);
    if (key) {
      return {
        source,
        key,
        hash: hashText(`${source}:${key}`),
        explicit: true,
      };
    }
  }

  const fallback = fallbackSessionKey(body?.messages);
  return {
    source: fallback.source,
    key: fallback.key,
    hash: hashText(`${fallback.source}:${fallback.key}`),
    explicit: false,
  };
}

function normalizeSessionValue(value) {
  if (Array.isArray(value)) {
    return normalizeSessionValue(value[0]);
  }

  const text = String(value ?? "").trim();
  if (!text || text === "undefined" || text === "null") return "";
  return text.slice(0, 500);
}

function fallbackSessionKey(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { source: "fallback:empty", key: "empty" };
  }

  const firstUserMessage = messages.find((message) => {
    return message?.role === "user" && compactContent(message?.content).trim();
  });

  if (firstUserMessage) {
    return {
      source: "fallback:first-user",
      key: compactContent(firstUserMessage.content).slice(0, 4000),
    };
  }

  const stableMessages = messages
    .filter((message) => {
      return !["assistant", "tool", "system", "developer"].includes(message?.role);
    })
    .slice(0, 1)
    .map((message) => ({
      role: message?.role || "user",
      content: compactContent(message?.content).slice(0, 2000),
    }));

  return {
    source: "fallback:first-content",
    key: JSON.stringify(stableMessages),
  };
}

function compactContent(content) {
  if (typeof content === "string") return sanitizeClientContent(content);
  if (content == null) return "";
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text") return part.text;
        if (part?.text) return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return sanitizeClientContent(text);
  }
  return sanitizeClientContent(JSON.stringify(content));
}

function hashText(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function authorize(request) {
  if (!config.apiKey) return;

  const expected = `Bearer ${config.apiKey}`;
  if (request.headers.authorization !== expected) {
    throw new HttpError(401, "Invalid API key");
  }
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let text = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      text += chunk;
      if (text.length > 20 * 1024 * 1024) {
        reject(new HttpError(413, "Request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, "Invalid JSON"));
      }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, payload, requestId = undefined, startedAt = undefined) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload));
  if (requestId && startedAt) {
    logRequestEnd(requestId, status, startedAt);
  }
}

function sendError(response, error) {
  const status = error.status || 500;
  if (response.headersSent) {
    response.end();
    return;
  }

  sendJson(response, status, {
    error: {
      message: error.message || "Internal server error",
      type: status >= 500 ? "server_error" : "invalid_request_error",
      details: error.details,
    },
  });

  if (status >= 500) {
    console.error(error);
  }
}

function printStartupBanner() {
  console.log("");
  console.log(
    `${colors.bold}${colors.magenta}Lindy2API${colors.reset} ${colors.green}listening${colors.reset}`,
  );
  console.log(
    `${colors.bold}${colors.cyan}Base URL:${colors.reset} ${colors.bold}http://localhost:${config.port}/v1${colors.reset}`,
  );
  console.log(
    `${colors.bold}${colors.yellow}Port:${colors.reset} ${colors.bold}${config.port}${colors.reset} ${colors.gray}(set PORT=... in .env to change it)${colors.reset}`,
  );
  console.log(
    `${colors.gray}Default model: ${config.lindy.defaultModel}; system messages passed: ${config.lindy.includeSystemMessages}${colors.reset}`,
  );
  console.log(
    `${colors.gray}Tool docs: ${config.lindy.toolDocsUrl || "not configured"}${colors.reset}`,
  );
}

async function printStartupModels() {
  const models = await lindy.listModels();
  const modelIds = models.map((model) => model.id || model.value).filter(Boolean);

  console.log(`${colors.bold}${colors.green}Available models:${colors.reset}`);
  for (const id of modelIds) {
    console.log(`  ${colors.cyan}- ${id}${colors.reset}`);
  }
  console.log("");
}

function logRequestStart(requestId, request, url) {
  if (url.pathname === "/health") return;
  console.log(
    `${colors.gray}[${requestId}] -> ${request.method} ${url.pathname}${colors.reset}`,
  );
}

function logRequestEnd(requestId, status, startedAt) {
  const color = status >= 500 ? colors.red : status >= 400 ? colors.yellow : colors.green;
  console.log(
    `${color}[${requestId}] <- ${status} ${Date.now() - startedAt}ms${colors.reset}`,
  );
}
