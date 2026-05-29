import { makeToolCall } from "./openai.js";

export const TOOL_ADAPTER_VERSION = 3;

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
    ? `Docs: ${docsUrl}. If unsure about a tool's arguments, call webfetch(url="${docsUrl}") first.`
    : "If unsure about a tool's arguments, infer from its signature and tool-result errors.";

  return [
    "Tool adapter mode. Return JSON only.",
    "Your job is to choose external tool calls, not execute them.",
    "For local files, commands, search, or edits, choose a tool; the client executes it.",
    "For unknown files, use glob/grep first. For large files, read small ranges with offset/limit.",
    "Before editing existing files, read the target area; use exact oldString edits when available.",
    docsInstruction,
    "",
    `Tools: ${renderToolSignatures(specs)}`,
    "",
    toolChoiceInstruction(toolChoice),
    "",
    'Need tool: {"type":"tool_call","tool_calls":[{"name":"TOOL_NAME","arguments":{}}]}',
    'Final answer: {"type":"final","content":"..."}',
    "Rules: JSON only. Use exact tool names. Arguments object only. Do not answer directly when a tool is needed.",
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
    };
  }

  if (parsed.type === "final" || parsed.content) {
    return {
      content: String(parsed.content ?? ""),
      toolCalls: [],
      raw: text,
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
      content: text,
      toolCalls: [],
      raw: text,
    };
  }

  return {
    content: "",
    toolCalls,
    raw: text,
  };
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
    return "Tool choice: auto. Use a tool only when useful.";
  }

  if (toolChoice === "required") {
    return "Tool choice: required. You must call at least one tool.";
  }

  const name = toolChoice?.function?.name || toolChoice?.name;
  if (name) {
    return `Tool choice: call ${name}.`;
  }

  return `Tool choice: ${JSON.stringify(toolChoice)}.`;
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
