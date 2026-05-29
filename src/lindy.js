import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SocketClusterClient } from "./socketcluster.js";
import {
  FALLBACK_MODELS,
  HttpError,
  normalizeMessages,
  renderNormalizedMessages,
} from "./openai.js";
import {
  parseToolAdapterResponse,
  renderToolRepairPrompt,
  renderToolPrompt,
  TOOL_ADAPTER_VERSION,
} from "./tool_adapter.js";

const HOME_QUERY = `
query Lindy2ApiHome($workspaceUrl: String!) {
  me {
    id
    workspaceMembershipFor(input: { url: $workspaceUrl }) {
      workspace {
        id
        url
        name
        nodeId
      }
      nodeId
    }
    managedAgent(workspaceUrl: $workspaceUrl, managedAgentType: CHIEF_OF_STAFF) {
      id
      nodeId
      name
      model
      url
      managedAgentInfo {
        availableModels {
          value
          label
          description
          isDefault
          isDeprecated
        }
      }
    }
  }
}
`;

const BOOTSTRAP_QUERY = `
query Lindy2ApiBootstrap {
  me {
    id
    workspaceMemberships {
      workspace {
        id
        url
        name
        nodeId
      }
      nodeId
    }
  }
}
`;

const CREATE_TASK_MUTATION = `
mutation Lindy2ApiCreateTaskFromUserMessage($input: CreateTaskFromUserMessageInput!) {
  createTaskFromUserMessage(input: $input) {
    __typename
    ... on Error {
      __isError: __typename
      message
    }
    ... on MutationCreateTaskFromUserMessageSuccess {
      data {
        task {
          nodeId
          rootSubTask {
            id
            subTaskId
            nodeId
            title
            url
            status
            modelOverride
            agentDefinition {
              id
              nodeId
              model
            }
            primaryRealtimeChannelWatermarkInfo {
              watermark
              nodeId
            }
          }
        }
      }
    }
  }
}
`;

const SEND_MESSAGE_MUTATION = `
mutation Lindy2ApiSendUserMessageToSubTask($input: SendUserMessageToSubTaskInput!) {
  sendUserMessageToSubTask(input: $input) {
    __typename
    ... on Error {
      __isError: __typename
      message
    }
    ... on MutationSendUserMessageToSubTaskSuccess {
      data {
        subTask {
          nodeId
          status
          modelOverride
          agentDefinition {
            model
            nodeId
          }
        }
      }
    }
  }
}
`;

const WS_TOKEN_MUTATION = `
mutation Lindy2ApiRequestWsAuthToken($input: RequestWSAuthTokenInput!) {
  requestWsAuthToken(input: $input) {
    __typename
    ... on Error {
      __isError: __typename
      message
    }
    ... on MutationRequestWsAuthTokenSuccess {
      data {
        authToken
      }
    }
  }
}
`;

const SUBTASK_TRANSCRIPT_QUERY = `
query Lindy2ApiSubTaskTranscript($nodeId: ID!, $blocksCount: Int!) {
  node(id: $nodeId) {
    __typename
    ... on SubTask {
      id
      status
      title
      blocks(last: $blocksCount) {
        edges {
          node {
            id
            events(first: 100) {
              edges {
                node {
                  __typename
                  id
                  timestamp
                  ... on TaskEventMessageSent {
                    display {
                      __typename
                      ... on TaskEventMessageSentDisplayUser {
                        text
                        aborted
                      }
                    }
                  }
                  ... on TaskEventCreditUsage {
                    id
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

const STATE_VERSION = 2;

export class LindyClient {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.homeCache = null;
    this.conversations = new ConversationStore({
      maxSize: config.maxConversations || 100,
      filePath: config.stateFile,
      logger,
    });
  }

  async listModels() {
    if (!this.config.cookie) {
      return FALLBACK_MODELS;
    }

    try {
      const home = await this.getHome();
      const models = home.availableModels.map((model) => ({
        id: model.value,
        description: model.description,
      }));
      return models.length ? models : FALLBACK_MODELS;
    } catch (error) {
      this.logger.warn?.(`Falling back to static model list: ${error.message}`);
      return FALLBACK_MODELS;
    }
  }

  async completeChat({ messages, model, session, tools, toolChoice, streamToken }) {
    if (!this.config.cookie) {
      throw new HttpError(500, "LINDY_COOKIE is required");
    }

    const normalizedMessages = normalizeMessages(messages, {
      includeSystemMessages: this.config.includeSystemMessages,
      maxMessages: this.config.maxMessages,
    });
    const hasTools = Array.isArray(tools) && tools.length > 0 && toolChoice !== "none";
    const conversation = this.conversations.find({
      session,
      messages: normalizedMessages,
      toolAdapterVersion: hasTools ? TOOL_ADAPTER_VERSION : null,
    });
    const promptMessages = conversation
      ? getConversationDelta(conversation, normalizedMessages)
      : normalizedMessages;
    const prompt = hasTools
      ? renderToolPrompt({
          messages: promptMessages,
          tools,
          toolChoice,
          docsUrl: this.config.toolDocsUrl,
        })
      : conversation
        ? renderNormalizedMessages(promptMessages)
        : renderNormalizedMessages(promptMessages, this.config.bridgePrompt);
    const requestModel = model || this.config.defaultModel || "auto";
    this.logger.info?.(
      `[lindy] completion start model=${requestModel} messages=${messages.length} promptChars=${prompt.length} mode=${conversation ? "continue" : "new"} session=${session?.source || "none"}:${session?.hash?.slice(0, 10) || "none"}`,
    );
    const home = await this.getHome();
    const socket = await this.openAuthenticatedSocket();
    let completion;
    let task;

    try {
      if (conversation) {
        task = conversation.task;
        await this.sendMessageToSubTask({
          subTaskId: task.subTaskId,
          message: prompt,
          modelOverride: mapModelOverride(requestModel),
        });
        this.logger.info?.(
          `[lindy] task reused subTaskId=${task.subTaskId} deltaMessages=${promptMessages.length}`,
        );
      } else {
        task = await this.createTaskFromUserMessage({
          message: prompt,
          agentDefinitionId: home.agentDefinitionId,
          workspaceUrl: home.workspaceUrl,
          modelOverride: mapModelOverride(requestModel),
        });
        this.logger.info?.(
          `[lindy] task created subTaskId=${task.subTaskId} status=${task.status} modelOverride=${task.modelOverride || "auto"}`,
        );
      }

      completion = await this.collectCompletionFromSocket({
        socket,
        subTaskId: task.subTaskId,
        subTaskNodeId: task.subTaskNodeId,
        afterAssistantEventId: conversation?.lastAssistantEventId,
        timeoutMs: this.config.completionTimeoutMs,
        streamToken,
      });

      if (!completion.content) {
        completion = await this.refetchTranscript(task.subTaskNodeId);
      }

      if (hasTools) {
        const parsed = parseToolAdapterResponse(completion.content, tools);
        logParsedToolResponse(this.logger, parsed, "initial");
        completion = {
          ...completion,
          content: parsed.content,
          toolCalls: parsed.toolCalls,
          rawContent: parsed.raw,
        };

        if (!parsed.parsed && !completion.toolCalls?.length) {
          const repairPrompt = renderToolRepairPrompt({
            previousText: parsed.raw,
            tools,
            docsUrl: this.config.toolDocsUrl,
          });
          this.logger.info?.(
            `[lindy] tool response was prose; requesting JSON repair promptChars=${repairPrompt.length}`,
          );
          await this.sendMessageToSubTask({
            subTaskId: task.subTaskId,
            message: repairPrompt,
            modelOverride: mapModelOverride(requestModel),
          });
          const repaired = await this.collectCompletionFromSocket({
            socket,
            subTaskId: task.subTaskId,
            subTaskNodeId: task.subTaskNodeId,
            afterAssistantEventId: completion.lastAssistantEventId,
            timeoutMs: this.config.completionTimeoutMs,
          });
          const reparsed = parseToolAdapterResponse(repaired.content, tools);
          logParsedToolResponse(this.logger, reparsed, "repair");
          completion = {
            ...repaired,
            content: reparsed.content,
            toolCalls: reparsed.toolCalls,
            rawContent: reparsed.raw,
          };
        }
      }

      const nextHistory = [
        ...normalizedMessages,
        {
          role: "assistant",
          content:
            completion.rawContent ||
            completion.content ||
            (completion.toolCalls?.length
              ? `TOOL_CALLS:\n${JSON.stringify(completion.toolCalls)}`
              : ""),
        },
      ];
      this.conversations.upsert({
        session,
        task,
        history: nextHistory,
        lastAssistantEventId: completion.lastAssistantEventId,
        toolAdapterVersion: hasTools ? TOOL_ADAPTER_VERSION : null,
      });

      return {
        ...completion,
        task,
      };
    } finally {
      socket.close();
    }
  }

  async sendMessageToSubTask({ subTaskId, message, modelOverride = null }) {
    const response = await this.graphql(SEND_MESSAGE_MUTATION, {
      input: {
        subTaskId,
        message,
        attachmentIds: [],
        timeZone: this.config.timeZone,
        interactionPoint: "task_view",
        sentAt: new Date().toISOString(),
        modelOverride,
        setAsDefaultModel: false,
      },
    });

    const result = response.data?.sendUserMessageToSubTask;
    assertMutationSuccess(result, "sendUserMessageToSubTask");
    return result.data.subTask;
  }

  async getHome() {
    if (this.homeCache) return this.homeCache;

    let workspaceUrl = this.config.workspaceUrl;
    if (!workspaceUrl) {
      const bootstrap = await this.graphql(BOOTSTRAP_QUERY, {});
      workspaceUrl =
        bootstrap.data?.me?.workspaceMemberships?.[0]?.workspace?.url || "";
    }

    if (!workspaceUrl) {
      throw new HttpError(
        500,
        "LINDY_WORKSPACE_URL is required and could not be discovered",
      );
    }

    const response = await this.graphql(HOME_QUERY, { workspaceUrl });
    const me = response.data?.me;
    const managedAgent = me?.managedAgent;
    const agentDefinitionId =
      this.config.agentDefinitionId || managedAgent?.id || "";

    if (!agentDefinitionId) {
      throw new HttpError(
        500,
        "LINDY_AGENT_DEFINITION_ID is required and could not be discovered",
      );
    }

    this.homeCache = {
      identityId: me.id,
      workspaceUrl,
      agentDefinitionId,
      agentDefinitionNodeId: managedAgent?.nodeId,
      agentName: managedAgent?.name,
      availableModels: managedAgent?.managedAgentInfo?.availableModels ?? [],
    };
    return this.homeCache;
  }

  async createTaskFromUserMessage({
    message,
    agentDefinitionId,
    workspaceUrl,
    modelOverride,
  }) {
    const response = await this.graphql(CREATE_TASK_MUTATION, {
      input: {
        message,
        agentDefinitionId,
        workspaceUrl,
        attachmentIds: [],
        timeZone: this.config.timeZone,
        interactionPoint: "home",
        sentAt: new Date().toISOString(),
        modelOverride,
        setAsDefaultModel: false,
      },
    });

    const result = response.data?.createTaskFromUserMessage;
    assertMutationSuccess(result, "createTaskFromUserMessage");

    const rootSubTask = result.data?.task?.rootSubTask;
    if (!rootSubTask?.id || !rootSubTask?.nodeId) {
      throw new Error("createTaskFromUserMessage did not return rootSubTask");
    }

    return {
      subTaskId: rootSubTask.subTaskId || rootSubTask.id,
      subTaskNodeId: rootSubTask.nodeId,
      status: rootSubTask.status,
      title: rootSubTask.title,
      url: rootSubTask.url,
      modelOverride: rootSubTask.modelOverride,
    };
  }

  async openAuthenticatedSocket() {
    const socket = new SocketClusterClient({
      url: this.config.websocketUrl,
      logger: this.logger,
    });

    await socket.connect();
    const handshake = await socket.handshake();
    const socketId = handshake?.id;
    if (!socketId) {
      throw new Error("SocketCluster handshake did not return socket id");
    }

    const tokenResponse = await this.graphql(WS_TOKEN_MUTATION, {
      input: { socketId },
    });
    const tokenResult = tokenResponse.data?.requestWsAuthToken;
    assertMutationSuccess(tokenResult, "requestWsAuthToken");

    const authToken = tokenResult.data?.authToken;
    if (!authToken) {
      throw new Error("requestWsAuthToken did not return authToken");
    }

    const auth = await socket.authenticate(authToken);
    if (auth?.isAuthenticated === false || auth?.authError) {
      throw new Error(`SocketCluster authentication failed: ${auth.authError}`);
    }
    this.logger.info?.(`[lindy] websocket authenticated socketId=${socketId}`);

    return socket;
  }

  async collectCompletionFromSocket({
    socket,
    subTaskId,
    subTaskNodeId,
    afterAssistantEventId,
    timeoutMs,
    streamToken,
  }) {
    const channel = `sub-task$$${subTaskId}`;
    const state = {
      content: "",
      status: "",
      usage: null,
      model: null,
      lastAssistantEventId: null,
      completed: false,
    };

    await socket.subscribe(channel, (message) => {
      applyRealtimeMessage(state, message, streamToken);
    });
    this.logger.info?.(`[lindy] subscribed ${channel}`);

    await this.waitForCompletion({
      state,
      subTaskNodeId,
      afterAssistantEventId,
      timeoutMs,
      streamToken,
    });

    if (!state.content) {
      return this.refetchTranscript(subTaskNodeId);
    }

    return {
      content: state.content,
      usage: state.usage,
      model: state.model,
      lastAssistantEventId: state.lastAssistantEventId,
      status: state.status,
    };
  }

  async waitForCompletion({
    state,
    subTaskNodeId,
    afterAssistantEventId,
    timeoutMs,
    streamToken,
  }) {
    const startedAt = Date.now();
    let lastPollAt = 0;
    let lastPollError = null;

    while (Date.now() - startedAt <= timeoutMs) {
      if (state.completed) return;

      const shouldPoll = Date.now() - lastPollAt > 2500;
      if (shouldPoll) {
        lastPollAt = Date.now();
        try {
          const transcript = await this.refetchTranscript(subTaskNodeId);
          const hasNewAssistantEvent =
            !afterAssistantEventId ||
            (transcript.lastAssistantEventId &&
              transcript.lastAssistantEventId !== afterAssistantEventId);

          if (transcript.status) state.status = transcript.status;
          if (transcript.usage) state.usage = transcript.usage;
          if (transcript.model) state.model = transcript.model;
          if (hasNewAssistantEvent) {
            state.lastAssistantEventId = transcript.lastAssistantEventId;
            mergeFullText(state, transcript.content, streamToken);
          }

          if (isTerminalStatus(transcript.status) && hasNewAssistantEvent) {
            state.completed = true;
            this.logger.info?.(
              `[lindy] completed status=${transcript.status} contentChars=${state.content.length}`,
            );
            return;
          }
        } catch (error) {
          lastPollError = error;
          this.logger.debug?.(`Transcript poll failed: ${error.message}`);
        }
      }

      await delay(100);
    }

    const suffix = lastPollError ? ` Last poll error: ${lastPollError.message}` : "";
    throw new Error(
      `Timed out waiting for Lindy completion after ${timeoutMs}ms. Last status: ${
        state.status || "unknown"
      }.${suffix}`,
    );
  }

  async refetchTranscript(subTaskNodeId) {
    const response = await this.graphql(SUBTASK_TRANSCRIPT_QUERY, {
      nodeId: subTaskNodeId,
      blocksCount: 25,
    });

    const subTask = response.data?.node;
    if (!subTask || subTask.__typename !== "SubTask") {
      return {
        content: "",
        usage: null,
        model: null,
        status: "unknown",
      };
    }

    let lastAssistantText = "";
    let usage = null;
    let model = null;
    let lastAssistantEventId = null;

    for (const blockEdge of subTask.blocks?.edges ?? []) {
      for (const eventEdge of blockEdge.node?.events?.edges ?? []) {
        const event = eventEdge.node;
        if (event.__typename === "TaskEventMessageSent") {
          const text = event.display?.text;
          if (typeof text === "string") {
            lastAssistantText = text;
            lastAssistantEventId = event.id;
          }
        }
        if (event.__typename === "TaskEventCreditUsage") {
          const parsed = parseUsage(event);
          usage = parsed.usage ?? usage;
          model = parsed.model ?? model;
        }
      }
    }

    return {
      content: lastAssistantText,
      usage,
      model,
      lastAssistantEventId,
      status: subTask.status,
    };
  }

  async graphql(query, variables) {
    const headers = {
      Accept: "application/graphql-response+json, application/json",
      "Content-Type": "application/json",
      "X-Lindy-CSRF-Protection": "1",
      Origin: this.config.origin,
      Referer: this.config.referer,
      "User-Agent": this.config.userAgent,
    };

    if (this.config.cookie) {
      headers.Cookie = this.config.cookie;
    }

    const response = await fetch(this.config.graphqlUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });

    const text = await response.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch (error) {
      throw new Error(
        `Lindy GraphQL returned non-JSON HTTP ${response.status}: ${text.slice(0, 300)}`,
      );
    }

    if (!response.ok) {
      throw new Error(
        `Lindy GraphQL HTTP ${response.status}: ${JSON.stringify(json).slice(0, 500)}`,
      );
    }

    if (json.errors?.length) {
      throw new Error(`Lindy GraphQL error: ${JSON.stringify(json.errors)}`);
    }

    return json;
  }
}

function applyRealtimeMessage(state, message, streamToken) {
  const eventType = message?.eventType || message?.type;
  const payload = message?.payload ?? message;

  if (eventType === "subTaskUpdated") {
    const status = payload?.update?.status || payload?.status;
    if (status) state.status = status;
    if (isTerminalStatus(status)) state.completed = true;
    return;
  }

  if (eventType === "streamEventText") {
    if (payload?.field && payload.field !== "display.text") return;
    appendText(state, payload?.chunk, streamToken);
    return;
  }

  if (eventType === "upsertEvent") {
    applyTaskEvent(state, payload?.event, streamToken);
    return;
  }

  if (payload?.__typename) {
    applyTaskEvent(state, payload, streamToken);
  }
}

function applyTaskEvent(state, event, streamToken) {
  if (!event) return;

  if (event.__typename === "TaskEventMessageSent") {
    state.lastAssistantEventId = event.id || state.lastAssistantEventId;
    mergeFullText(state, event.display?.text, streamToken);
    return;
  }

  if (event.__typename === "TaskEventCreditUsage") {
    const parsed = parseUsage(event);
    state.usage = parsed.usage ?? state.usage;
    state.model = parsed.model ?? state.model;
  }
}

function appendText(state, chunk, streamToken) {
  if (typeof chunk !== "string" || chunk.length === 0) return;
  state.content += chunk;
  streamToken?.(chunk);
}

function mergeFullText(state, text, streamToken) {
  if (typeof text !== "string" || text.length === 0) return;

  if (!state.content) {
    appendText(state, text, streamToken);
    return;
  }

  if (text.startsWith(state.content)) {
    appendText(state, text.slice(state.content.length), streamToken);
  }
}

function parseUsage(event) {
  const source = event?.source;
  if (source?.type !== "llm_call") {
    return {
      usage: null,
      model: null,
    };
  }

  const promptTokens = Number(source.input?.tokens ?? 0);
  const completionTokens = Number(source.output?.tokens ?? 0);

  return {
    model: source.model,
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

function isTerminalStatus(status) {
  const normalized = String(status ?? "").toLowerCase();
  return ["completed", "complete", "failed", "cancelled", "canceled"].includes(
    normalized,
  );
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertMutationSuccess(result, name) {
  if (!result) {
    throw new Error(`${name} returned no result`);
  }

  if (result.__typename === "Error" || result.__isError) {
    throw new Error(`${name} failed: ${result.message || "unknown error"}`);
  }

  if (!String(result.__typename ?? "").endsWith("Success")) {
    throw new Error(`${name} returned ${result.__typename || "unknown type"}`);
  }
}

function mapModelOverride(model) {
  if (!model || model === "lindy-auto") return "auto";
  return model;
}

function logParsedToolResponse(logger, parsed, stage) {
  if (parsed.toolCalls?.length) {
    const names = parsed.toolCalls
      .map((toolCall) => toolCall.function?.name || "unknown")
      .join(",");
    logger.info?.(`[lindy] tool ${stage} parsed calls=${names}`);
    return;
  }

  if (parsed.parsed) {
    logger.info?.(
      `[lindy] tool ${stage} parsed final contentChars=${parsed.content?.length || 0}`,
    );
    return;
  }

  logger.info?.(
    `[lindy] tool ${stage} response prose rawChars=${parsed.raw?.length || 0}`,
  );
}

function getConversationDelta(conversation, incomingMessages) {
  const incomingSignatures = incomingMessages.map(messageSignature);
  const hasPrefix = isSignaturePrefix(
    conversation.historySignatures,
    incomingSignatures,
  );

  if (hasPrefix) {
    const delta = incomingMessages.slice(conversation.historyLength);
    if (delta.length > 0) return delta;
  }

  return incomingMessages.slice(-6);
}

class ConversationStore {
  constructor({ maxSize, filePath, logger }) {
    this.maxSize = maxSize;
    this.filePath = path.resolve(process.cwd(), filePath || ".lindy2api-state.json");
    this.logger = logger;
    this.items = [];
    this.load();
  }

  find({ session, messages, toolAdapterVersion }) {
    const sessionKeyHash = sessionKeyToHash(session);
    if (sessionKeyHash) {
      const bySession = this.items.find((item) => {
        return (
          item.sessionKeyHash === sessionKeyHash &&
          matchesToolAdapterVersion(item, toolAdapterVersion)
        );
      });
      if (bySession) {
        bySession.lastUsedAt = Date.now();
        return bySession;
      }
    }

    let best = null;
    const incomingSignatures = messages.map(messageSignature);

    for (const item of this.items) {
      if (!matchesToolAdapterVersion(item, toolAdapterVersion)) continue;
      if (!isSignaturePrefix(item.historySignatures, incomingSignatures)) continue;
      if (!best || item.historyLength > best.historyLength) {
        best = item;
      }
    }

    if (best) {
      best.lastUsedAt = Date.now();
    }
    return best;
  }

  upsert(nextItem) {
    const sessionKeyHash = sessionKeyToHash(nextItem.session);
    const existingIndex = this.items.findIndex((item) => {
      return (
        item.task.subTaskId === nextItem.task.subTaskId ||
        (sessionKeyHash && item.sessionKeyHash === sessionKeyHash)
      );
    });
    const historySignatures = nextItem.history.map(messageSignature);

    const item = {
      sessionKeyHash,
      sessionSource: nextItem.session?.source || "none",
      sessionExplicit: Boolean(nextItem.session?.explicit),
      toolAdapterVersion: nextItem.toolAdapterVersion || null,
      task: nextItem.task,
      lastAssistantEventId: nextItem.lastAssistantEventId,
      historyLength: historySignatures.length,
      historySignatures,
      createdAt:
        existingIndex >= 0 ? this.items[existingIndex].createdAt : Date.now(),
      lastUsedAt: Date.now(),
    };

    if (existingIndex >= 0) {
      this.items.splice(existingIndex, 1, item);
    } else {
      this.items.push(item);
    }

    this.prune();
    this.save();
  }

  prune() {
    if (this.items.length <= this.maxSize) return;

    this.items.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    this.items.length = this.maxSize;
  }

  load() {
    if (!fs.existsSync(this.filePath)) return;

    try {
      const json = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (json.version !== STATE_VERSION) {
        this.logger.info?.(
          `[state] ignoring old state version ${json.version ?? "unknown"} from ${this.filePath}`,
        );
        return;
      }
      const items = Array.isArray(json.items) ? json.items : [];
      this.items = items
        .filter((item) => {
          return (
            item?.task?.subTaskId &&
            item?.task?.subTaskNodeId &&
            Array.isArray(item.historySignatures)
          );
        })
        .map((item) => ({
          sessionKeyHash: item.sessionKeyHash || null,
          sessionSource: item.sessionSource || "legacy",
          sessionExplicit: Boolean(item.sessionExplicit),
          toolAdapterVersion: item.toolAdapterVersion || null,
          task: item.task,
          lastAssistantEventId: item.lastAssistantEventId || null,
          historyLength: item.historySignatures.length,
          historySignatures: item.historySignatures,
          createdAt: Number(item.createdAt || Date.now()),
          lastUsedAt: Number(item.lastUsedAt || Date.now()),
        }));
      this.prune();
      this.logger.info?.(
        `[state] loaded ${this.items.length} conversation mapping(s) from ${this.filePath}`,
      );
    } catch (error) {
      this.logger.warn?.(`[state] could not load ${this.filePath}: ${error.message}`);
    }
  }

  save() {
    const payload = {
      version: STATE_VERSION,
      savedAt: new Date().toISOString(),
      items: this.items,
    };

    try {
      fs.writeFileSync(this.filePath, JSON.stringify(payload, null, 2));
    } catch (error) {
      this.logger.warn?.(`[state] could not save ${this.filePath}: ${error.message}`);
    }
  }
}

function sessionKeyToHash(session) {
  if (!session?.key) return null;
  return crypto
    .createHash("sha256")
    .update(session.key)
    .digest("hex");
}

function matchesToolAdapterVersion(item, requestedVersion) {
  if (!requestedVersion) return true;
  return item.toolAdapterVersion === requestedVersion;
}

function isSignaturePrefix(prefix, incoming) {
  if (prefix.length > incoming.length) return false;

  for (let index = 0; index < prefix.length; index += 1) {
    if (prefix[index] !== incoming[index]) return false;
  }

  return true;
}

function messageSignature(message) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ role: message.role, content: message.content }))
    .digest("hex");
}
