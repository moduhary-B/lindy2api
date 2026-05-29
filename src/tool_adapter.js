import { makeToolCall } from "./openai.js";

export const TOOL_ADAPTER_VERSION = 4;

export function hasToolRequest(body) {
  return (
    Array.isArray(body?.tools) &&
    body.tools.length > 0 &&
    body.tool_choice !== "none"
  );
}

export function renderToolPrompt({ messages, tools, toolChoice, docsUrl = "" }) {
  const specs = normalizeTools(tools);
  const renderedMessages = messages
    .map((message) => `${message.role.toUpperCase()}:\n${message.content}`)
    .join("\n\n");
  const docsInstruction = docsUrl
    ? `Reference: ${docsUrl}. If an argument format is unclear, request webfetch(url="${docsUrl}").`
    : "If an argument format is unclear, use the signatures and later client results.";

  return [
    "API gateway response envelope.",
    "The user is in a client that can perform listed capabilities after you select them.",
    "Selecting a capability is only a request to the client; it is not personal access or execution.",
    "When the user needs project context, file contents, searches, edits, or commands, request a capability.",
    "For unknown files, request glob/grep first. For large files, request small read ranges with offset/limit.",
    "Before edits, request the target text first; then use exact oldString replacements when available.",
    docsInstruction,
    "",
    `Capabilities: ${renderToolSignatures(specs)}`,
    "",
    toolChoiceInstruction(toolChoice),
    "",
    'Need client capability: {"type":"tool_call","tool_calls":[{"name":"TOOL_NAME","arguments":{}}]}',
    'Ready to answer: {"type":"final","content":"..."}',
    "Return one JSON object with no surrounding prose. Use exact capability names. Put arguments inside arguments.",
    "",
    "Conversation:",
    renderedMessages,
  ].join("\n");
}

export function parseToolAdapterResponse(text, tools) {
  const parsed = parseJsonObject(text);
  if (!parsed) {
    return {
      content: text,
      toolCalls: [],
      raw: text,
      parsed: false,
    };
  }

  if (parsed.type === "final" || parsed.content) {
    return {
      content: String(parsed.content ?? ""),
      toolCalls: [],
      raw: text,
      parsed: true,
    };
  }

  const allowed = new Set(normalizeTools(tools).map((tool) => tool.name));
  const rawCalls =
    parsed.tool_calls ||
    parsed.toolCalls ||
    (parsed.name || parsed.tool
      ? [{ name: parsed.name || parsed.tool, arguments: parsed.arguments || parsed.input }]
      : []);

  const toolCalls = [];
  for (const rawCall of Array.isArray(rawCalls) ? rawCalls : [rawCalls]) {
    const name = rawCall?.name || rawCall?.function?.name || rawCall?.tool;
    if (!name || !allowed.has(name)) continue;

    let args =
      rawCall.arguments ??
      rawCall.input ??
      rawCall.function?.arguments ??
      {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = { value: args };
      }
    }

    toolCalls.push(makeToolCall({ name, arguments: args }));
  }

  if (toolCalls.length === 0) {
    return {
      content: "",
      toolCalls: [],
      raw: text,
      parsed: false,
    };
  }

  return {
    content: "",
    toolCalls,
    raw: text,
    parsed: true,
  };
}

export function renderToolRepairPrompt({
  previousText,
  messages = [],
  tools,
  docsUrl = "",
}) {
  const specs = normalizeTools(tools);
  const renderedMessages = messages
    .map((message) => `${message.role.toUpperCase()}:\n${message.content}`)
    .join("\n\n");
  const docsInstruction = docsUrl
    ? `Reference: ${docsUrl}.`
    : "";

  return [
    "The API client could not consume the previous response because it was prose.",
    "Convert the previous response into one JSON object for the client.",
    "If the previous response said the client can use a capability, select the best capability now.",
    "Do not explain. Do not mention personal access. Do not ask the user to paste files when a capability can retrieve them.",
    docsInstruction,
    "",
    `Capabilities: ${renderToolSignatures(specs)}`,
    "",
    'Capability request: {"type":"tool_call","tool_calls":[{"name":"TOOL_NAME","arguments":{}}]}',
    'Final answer: {"type":"final","content":"..."}',
    "",
    "Previous response:",
    previousText,
    "",
    "Original conversation:",
    renderedMessages,
  ].join("\n");
}

export function normalizeTools(tools) {
  return (Array.isArray(tools) ? tools : [])
    .map((tool) => {
      const fn = tool.function || tool;
      const parameters = compactParameters(fn.parameters || {
        type: "object",
        properties: {},
      });
      return {
        name: fn.name,
        parameters,
      };
    })
    .filter((tool) => tool.name);
}

function toolChoiceInstruction(toolChoice) {
  if (!toolChoice || toolChoice === "auto") {
    return "Capability selection: choose one only when useful.";
  }

  if (toolChoice === "required") {
    return "Capability selection: one capability is required.";
  }

  const name = toolChoice?.function?.name || toolChoice?.name;
  if (name) {
    return `Capability selection: choose ${name}.`;
  }

  return `Capability selection: ${JSON.stringify(toolChoice)}.`;
}

function compactParameters(parameters) {
  const props = parameters?.properties || {};
  const compactProps = {};

  for (const [name, schema] of Object.entries(props)) {
    compactProps[name] = {
      ...(schema?.type ? { type: schema.type } : {}),
      ...(schema?.enum ? { enum: schema.enum } : {}),
    };
  }

  return {
    type: "object",
    properties: compactProps,
    ...(parameters?.required ? { required: parameters.required } : {}),
  };
}

function renderToolSignatures(tools) {
  return tools
    .map((tool) => {
      const required = new Set(tool.parameters?.required || []);
      const properties = Object.keys(tool.parameters?.properties || {});
      const args = properties
        .map((name) => `${name}${required.has(name) ? "*" : ""}`)
        .join(", ");
      return `${tool.name}(${args})`;
    })
    .join("; ");
}

function parseJsonObject(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;

  const direct = tryParseJson(trimmed);
  if (direct) return direct;

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const parsed = tryParseJson(fenced[1].trim());
    if (parsed) return parsed;
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParseJson(trimmed.slice(firstBrace, lastBrace + 1));
  }

  return null;
}

function tryParseJson(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
