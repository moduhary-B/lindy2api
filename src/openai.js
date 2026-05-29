export const FALLBACK_MODELS = [
  {
    id: "auto",
    description: "Lindy picks the best model",
  },
  {
    id: "gemini_3_5_flash_no_thinking",
    description:
      "Google fast model with minimal thinking for lower latency",
  },
  {
    id: "gemini_3_1_pro",
    description: "Google advanced reasoning model",
  },
  {
    id: "gpt5_5",
    description: "OpenAI model exposed by Lindy",
  },
  {
    id: "claude4_7_opus",
    description: "Anthropic Opus exposed by Lindy",
  },
  {
    id: "claude4_6_sonnet",
    description: "Anthropic Sonnet exposed by Lindy",
  },
  {
    id: "claude4_5_haiku",
    description: "Anthropic Haiku exposed by Lindy",
  },
  {
    id: "atlascloud_deepseek_v4_flash",
    description: "DeepSeek V4 Flash served by Atlas Cloud",
  },
  {
    id: "atlascloud_deepseek_v4_flash_max",
    description: "DeepSeek V4 Flash Max served by Atlas Cloud",
  },
  {
    id: "atlascloud_deepseek_v4_pro",
    description: "DeepSeek V4 Pro served by Atlas Cloud",
  },
];

export function modelListResponse(models) {
  const now = Math.floor(Date.now() / 1000);
  const data = (models?.length ? models : FALLBACK_MODELS).map((model) => ({
    id: model.id || model.value,
    object: "model",
    created: now,
    owned_by: "lindy",
  }));

  return {
    object: "list",
    data,
  };
}

export function renderMessages(messages, options = {}) {
  const normalized = normalizeMessages(messages, options);

  if (normalized.length === 0) {
    throw new HttpError(400, "messages must contain text content");
  }

  return renderNormalizedMessages(normalized, options.bridgePrompt);
}

export function normalizeMessages(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new HttpError(400, "messages must be a non-empty array");
  }

  const includeSystemMessages = Boolean(options.includeSystemMessages);
  const maxMessages = Math.max(1, Number(options.maxMessages || messages.length));
  const trimmedMessages = messages.slice(-maxMessages);
  const normalized = [];
  for (const message of trimmedMessages) {
    const role = normalizeRole(message.role);
    if (!includeSystemMessages && (role === "system" || role === "developer")) {
      continue;
    }

    const content = stringifyMessage(message, role);
    if (!content) continue;

    normalized.push({ role, content });
  }

  return normalized;
}

export function renderNormalizedMessages(messages, bridgePrompt = "") {
  if (!bridgePrompt) {
    return messages.map((message) => `${message.role.toUpperCase()}:\n${message.content}`).join("\n\n");
  }

  const rendered = messages
    .map((message) => `${message.role.toUpperCase()}:\n${message.content}`)
    .join("\n\n");
  return `${bridgePrompt}\n\nConversation:\n${rendered}`;
}

export function completionResponse({ requestModel, content, usage, toolCalls }) {
  const created = Math.floor(Date.now() / 1000);
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
  return {
    id: `chatcmpl-lindy-${created}-${randomId()}`,
    object: "chat.completion",
    created,
    model: requestModel,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: hasToolCalls ? null : content,
          ...(hasToolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: hasToolCalls ? "tool_calls" : "stop",
      },
    ],
    usage: usage ?? {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    },
  };
}

export function makeToolCall({ name, arguments: args }) {
  return {
    id: `call_${randomId()}`,
    type: "function",
    function: {
      name,
      arguments:
        typeof args === "string" ? args : JSON.stringify(args ?? {}),
    },
  };
}

export function streamChunk({ requestModel, content = "", finishReason = null }) {
  return {
    id: `chatcmpl-lindy-stream-${randomId()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: requestModel,
    choices: [
      {
        index: 0,
        delta: finishReason ? {} : { content },
        finish_reason: finishReason,
      },
    ],
  };
}

export function sseData(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.details = details;
  }
}

function normalizeRole(role) {
  if (
    role === "assistant" ||
    role === "system" ||
    role === "developer" ||
    role === "tool"
  ) {
    return role;
  }
  return "user";
}

function stringifyContent(content) {
  if (typeof content === "string") return sanitizeClientContent(content).trim();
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
      .join("\n")
      .trim();
    return sanitizeClientContent(text).trim();
  }

  return sanitizeClientContent(String(content)).trim();
}

function stringifyMessage(message, role) {
  const content = stringifyContent(message.content);
  const parts = [];

  if (content) {
    parts.push(content);
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const calls = message.tool_calls.map((toolCall) => ({
      id: toolCall.id,
      name: toolCall.function?.name || toolCall.name,
      arguments: toolCall.function?.arguments || toolCall.arguments,
    }));
    parts.push(`TOOL_CALLS:\n${JSON.stringify(calls)}`);
  }

  if (role === "tool") {
    const metadata = {
      tool_call_id: message.tool_call_id,
      name: message.name,
    };
    parts.unshift(`TOOL_RESULT_METADATA:\n${JSON.stringify(metadata)}`);
  }

  return parts.join("\n\n").trim();
}

function randomId() {
  return Math.random().toString(36).slice(2, 12);
}

export function sanitizeClientContent(text) {
  return String(text ?? "")
    .replace(/<system-reminder>[\s\S]*?(<\/system-reminder>|$)/gi, "")
    .replace(/<environment_context>[\s\S]*?(<\/environment_context>|$)/gi, "")
    .trim();
}
