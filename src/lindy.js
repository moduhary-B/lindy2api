import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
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
const require = createRequire(import.meta.url);

export class LindyClient {
  constructor(config, logger = console) {
    this.config = config;
    this.logger = logger;
    this.homeCache = null;
    this.conversations = createConversationStore({
      backend: config.stateBackend,
      maxSize: config.maxConversations || 100,
      jsonFilePath: config.stateFile,
      dbFilePath: config.stateDbFile,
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

  listConversations() {
    return this.conversations.list().map(publicConversation);
  }

  deleteConversation(identifier) {
    return this.conversations.delete(identifier);
  }

  clearConversations() {
    return this.conversations.clear();
  }

  async getConversationTitle({ session, messages = [], refresh = false, signal }) {
    const normalizedMessages = normalizeMessages(messages, {
      includeSystemMessages: this.config.includeSystemMessages,
      maxMessages: this.config.maxMessages,
    });
    const conversation =
      this.conversations.findBySession(session) ||
      (normalizedMessages.length
        ? this.conversations.find({
            session: null,
            messages: normalizedMessages,
            toolAdapterVersion: null,
            touch: false,
          })
        : null);

    return this.resolveConversationTitle(conversation, { refresh, signal });
  }

  async getLatestConversationTitle({ since = 0, refresh = false, signal }) {
    const threshold = Number(since || 0);
    const conversation = this.conversations.list().find((item) => {
      const timestamp = Math.max(Number(item.createdAt || 0), Number(item.lastUsedAt || 0));
      return timestamp >= threshold;
    });

    return this.resolveConversationTitle(conversation, { refresh, signal });
  }

  async resolveConversationTitle(conversation, { refresh = false, signal } = {}) {
    if (!conversation?.task) return "";

    let title = cleanTitle(conversation.task.title);
    if (refresh && this.config.cookie && conversation.task.subTaskNodeId) {
      try {
        const transcript = await this.refetchTranscript(conversation.task.subTaskNodeId, {
          signal,
        });
        if (cleanTitle(transcript.title)) {
          title = cleanTitle(transcript.title);
          this.conversations.updateTask(conversation.task.subTaskId, {
            ...conversation.task,
            title,
          });
        }
      } catch (error) {
        this.logger.debug?.(`Could not refresh Lindy title: ${error.message}`);
      }
    }

    return title;
  }

  async completeChat({
    messages,
    model,
    session,
    tools,
    toolChoice,
    streamToken,
    signal,
  }) {
    throwIfAborted(signal);
    if (!this.config.cookie) {
      throw new HttpError(500, "LINDY_COOKIE is required");
    }

    const normalizedMessages = normalizeMessages(messages, {
      includeSystemMessages: this.config.includeSystemMessages,
      maxMessages: this.config.maxMessages,
    });
    const hasTools = Array.isArray(tools) && tools.length > 0 && toolChoice !== "none";
    const requestModel = model || this.config.defaultModel || "auto";
    const completionTimeoutMs = hasTools
      ? Math.max(this.config.completionTimeoutMs, this.config.toolCompletionTimeoutMs)
      : this.config.completionTimeoutMs;
    if (hasTools) {
      const toolStepCount = countToolSteps(messages);
      if (toolStepCount >= this.config.toolStepWarnLimit) {
        this.logger.warn?.(
          `[lindy] high tool step count steps=${toolStepCount} warnLimit=${this.config.toolStepWarnLimit}`,
        );
      }
    }
    const conversation = this.conversations.find({
      session,
      messages: normalizedMessages,
      toolAdapterVersion: hasTools ? TOOL_ADAPTER_VERSION : null,
    });
    const modelChanged = Boolean(conversation?.model && conversation.model !== requestModel);
    const canReuseConversation = Boolean(conversation && !modelChanged);
    const promptMessages = canReuseConversation
      ? getConversationDelta(conversation, normalizedMessages)
      : normalizedMessages;
    const prompt = hasTools
      ? renderToolPrompt({
          messages: promptMessages,
          tools,
          toolChoice,
          docsUrl: this.config.toolDocsUrl,
        })
      : canReuseConversation
        ? renderNormalizedMessages(promptMessages)
        : renderNormalizedMessages(promptMessages, this.config.bridgePrompt);
    this.logger.info?.(
      `[lindy] completion start model=${requestModel} messages=${messages.length} promptChars=${prompt.length} mode=${canReuseConversation ? "continue" : modelChanged ? "new-model" : "new"} timeoutMs=${completionTimeoutMs} session=${session?.source || "none"}:${session?.hash?.slice(0, 10) || "none"}`,
    );
    const home = await this.getHome();
    throwIfAborted(signal);
    const socket = await this.openAuthenticatedSocket();
    let completion;
    let task;

    try {
      throwIfAborted(signal);
      if (canReuseConversation) {
        task = conversation.task;
        await this.sendMessageToSubTask({
          subTaskId: task.subTaskId,
          message: prompt,
          modelOverride: mapModelOverride(requestModel),
          signal,
        });
        this.logger.info?.(
          `[lindy] task reused subTaskId=${task.subTaskId} deltaMessages=${promptMessages.length}`,
        );
      } else {
        if (modelChanged) {
          this.logger.info?.(
            `[lindy] model changed for session; creating new task oldModel=${conversation.model} newModel=${requestModel}`,
          );
        }
        task = await this.createTaskFromUserMessage({
          message: prompt,
          agentDefinitionId: home.agentDefinitionId,
          workspaceUrl: home.workspaceUrl,
          modelOverride: mapModelOverride(requestModel),
          signal,
        });
        this.logger.info?.(
          `[lindy] task created subTaskId=${task.subTaskId} status=${task.status} modelOverride=${task.modelOverride || "auto"}`,
        );
      }

      completion = await this.collectCompletionFromSocket({
        socket,
        subTaskId: task.subTaskId,
        subTaskNodeId: task.subTaskNodeId,
        afterAssistantEventId: canReuseConversation
          ? conversation.lastAssistantEventId
          : undefined,
        timeoutMs: completionTimeoutMs,
        streamToken,
        signal,
      });

      if (!completion.content) {
        completion = await this.refetchTranscript(task.subTaskNodeId);
      }

      if (hasTools) {
        const parsed = parseToolAdapterResponse(completion.content, tools);
        logParsedToolResponse(this.logger, parsed, "initial", messages);
        completion = {
          ...completion,
          content: parsed.content,
          toolCalls: parsed.toolCalls,
          rawContent: parsed.raw,
        };

        if (!parsed.parsed && !completion.toolCalls?.length) {
          const repairPrompt = renderToolRepairPrompt({
            previousText: parsed.raw,
            messages: promptMessages,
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
            signal,
          });
          const repaired = await this.collectCompletionFromSocket({
            socket,
            subTaskId: task.subTaskId,
            subTaskNodeId: task.subTaskNodeId,
            afterAssistantEventId: completion.lastAssistantEventId,
            timeoutMs: completionTimeoutMs,
            signal,
          });
          const reparsed = parseToolAdapterResponse(repaired.content, tools);
          logParsedToolResponse(this.logger, reparsed, "repair", messages);
          completion = {
            ...repaired,
            content: reparsed.content,
            toolCalls: reparsed.toolCalls,
            rawContent: reparsed.raw,
          };

          if (!reparsed.parsed && !completion.toolCalls?.length) {
            throw new HttpError(
              502,
              `Lindy returned an invalid tool envelope after repair: ${String(reparsed.raw ?? "").slice(0, 120) || "empty"}`,
            );
          }
        }
      }

      task = {
        ...task,
        title: cleanTitle(completion.title) || cleanTitle(task.title),
      };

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
        model: requestModel,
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

  async sendMessageToSubTask({
    subTaskId,
    message,
    modelOverride = null,
    signal,
  }) {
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
    }, { signal });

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
    signal,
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
    }, { signal });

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
    signal,
  }) {
    const channel = `sub-task$$${subTaskId}`;
    const state = {
      content: "",
      status: "",
      title: "",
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
      signal,
    });

    if (!state.content) {
      return this.refetchTranscript(subTaskNodeId);
    }

    return {
      content: state.content,
      title: state.title,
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
    signal,
  }) {
    const startedAt = Date.now();
    const settleMs = Math.max(Number(this.config.completionSettleMs || 0), 0);
    let lastPollAt = 0;
    let lastPollError = null;
    let lastLoggedStatus = "";
    let lastContentLength = state.content.length;
    let lastProgressAt = Date.now();
    let lastProgressLogAt = 0;
    let terminalSeenAt = 0;

    while (Date.now() - startedAt <= timeoutMs) {
      throwIfAborted(signal);

      const shouldPoll = Date.now() - lastPollAt > 2500;
      if (shouldPoll) {
        lastPollAt = Date.now();
        try {
          const transcript = await this.refetchTranscript(subTaskNodeId, { signal });
          const hasNewAssistantEvent =
            Boolean(transcript.lastAssistantEventId) &&
            transcript.lastAssistantEventId !== afterAssistantEventId;

          if (transcript.status) state.status = transcript.status;
          if (transcript.title) state.title = transcript.title;
          if (transcript.usage) state.usage = transcript.usage;
          if (transcript.model) state.model = transcript.model;
          if (hasNewAssistantEvent) {
            state.lastAssistantEventId = transcript.lastAssistantEventId;
            mergeFullText(state, transcript.content, streamToken);
          }
        } catch (error) {
          lastPollError = error;
          this.logger.debug?.(`Transcript poll failed: ${error.message}`);
        }
      }

      const now = Date.now();
      if (state.content.length !== lastContentLength) {
        lastContentLength = state.content.length;
        lastProgressAt = now;
        if (now - lastProgressLogAt > 15000) {
          lastProgressLogAt = now;
          this.logger.info?.(
            `[lindy] progress status=${state.status || "unknown"} contentChars=${state.content.length}`,
          );
        }
      }

      if (state.status && state.status !== lastLoggedStatus) {
        lastLoggedStatus = state.status;
        this.logger.info?.(
          `[lindy] status=${state.status} contentChars=${state.content.length}`,
        );
      }

      const hasNewAssistantEvent =
        Boolean(state.lastAssistantEventId) &&
        state.lastAssistantEventId !== afterAssistantEventId;

      if (isTerminalStatus(state.status) && hasNewAssistantEvent) {
        if (!terminalSeenAt) {
          terminalSeenAt = now;
        }

        const quietForMs = now - Math.max(terminalSeenAt, lastProgressAt);
        if (quietForMs >= settleMs) {
          state.completed = true;
          this.logger.info?.(
            `[lindy] completed status=${state.status} contentChars=${state.content.length}`,
          );
          return;
        }
      } else {
        terminalSeenAt = 0;
      }

      await delay(100);
    }

    const suffix = lastPollError ? ` Last poll error: ${lastPollError.message}` : "";
    throw new Error(
      `Timed out waiting for Lindy completion after ${timeoutMs}ms. Last status: ${
        state.status || "unknown"
      }. Content chars: ${state.content.length}.${suffix}`,
    );
  }

  async refetchTranscript(subTaskNodeId, options = {}) {
    const response = await this.graphql(SUBTASK_TRANSCRIPT_QUERY, {
      nodeId: subTaskNodeId,
      blocksCount: 25,
    }, { signal: options.signal });

    const subTask = response.data?.node;
    if (!subTask || subTask.__typename !== "SubTask") {
      return {
        content: "",
        title: "",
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
      title: subTask.title,
      usage,
      model,
      lastAssistantEventId,
      status: subTask.status,
    };
  }

  async graphql(query, variables, options = {}) {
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
      signal: options.signal,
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
    if (payload?.eventId) {
      state.lastAssistantEventId = payload.eventId;
    }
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

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new Error("operation aborted");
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

function publicConversation(item) {
  return {
    id: item.id == null ? null : String(item.id),
    sessionKeyHash: item.sessionKeyHash,
    sessionSource: item.sessionSource,
    sessionExplicit: item.sessionExplicit,
    title: cleanTitle(item.task?.title),
    subTaskId: item.task?.subTaskId,
    subTaskNodeId: item.task?.subTaskNodeId,
    url: item.task?.url,
    model: item.model,
    toolAdapterVersion: item.toolAdapterVersion,
    historyLength: item.historyLength,
    createdAt: new Date(item.createdAt || Date.now()).toISOString(),
    lastUsedAt: new Date(item.lastUsedAt || Date.now()).toISOString(),
  };
}

function cleanTitle(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text || /^(untitled|new task|new chat)$/i.test(text)) return "";
  return text.slice(0, 120);
}

function mapModelOverride(model) {
  if (!model || model === "lindy-auto") return "auto";
  return model;
}

function logParsedToolResponse(logger, parsed, stage, previousMessages = []) {
  if (parsed.toolCalls?.length) {
    const summary = parsed.toolCalls.map(summarizeToolCall).join("; ");
    logger.info?.(`[lindy] tool ${stage} parsed calls=${summary}`);

    for (const toolCall of parsed.toolCalls) {
      const repeatCount = countPreviousToolCall(previousMessages, toolCall);
      if (repeatCount >= 2) {
        logger.warn?.(
          `[lindy] repeated tool call detected repeatCount=${repeatCount + 1} call=${summarizeToolCall(toolCall)}`,
        );
      }
    }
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

function summarizeToolCall(toolCall) {
  const name = toolCall.function?.name || "unknown";
  const args = parseToolArguments(toolCall.function?.arguments);

  if (name === "bash") {
    return `${name} command=${quoteLog(args.command)} workdir=${quoteLog(args.workdir)}`;
  }

  if (name === "read") {
    return `${name} filePath=${quoteLog(args.filePath)} offset=${args.offset ?? ""} limit=${args.limit ?? ""}`.trim();
  }

  if (name === "write") {
    return `${name} filePath=${quoteLog(args.filePath)} contentChars=${stringLength(args.content)}`;
  }

  if (name === "edit") {
    return `${name} filePath=${quoteLog(args.filePath)} oldChars=${stringLength(args.oldString)} newChars=${stringLength(args.newString)} replaceAll=${Boolean(args.replaceAll)}`;
  }

  if (name === "grep") {
    return `${name} pattern=${quoteLog(args.pattern)} path=${quoteLog(args.path)} include=${quoteLog(args.include)}`;
  }

  if (name === "glob") {
    return `${name} pattern=${quoteLog(args.pattern)} path=${quoteLog(args.path)}`;
  }

  if (name === "webfetch") {
    return `${name} url=${quoteLog(args.url)}`;
  }

  return `${name} args=${quoteLog(JSON.stringify(redactVerboseArgs(args)))}`;
}

function countPreviousToolCall(messages, toolCall) {
  const signature = toolCallSignature(toolCall);
  if (!signature) return 0;

  let count = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!Array.isArray(message?.tool_calls)) continue;
    for (const previous of message.tool_calls) {
      if (toolCallSignature(previous) === signature) {
        count += 1;
      }
    }
  }
  return count;
}

function countToolSteps(messages) {
  let count = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (Array.isArray(message?.tool_calls)) {
      count += message.tool_calls.length;
    }
    if (message?.role === "tool") {
      count += 1;
    }
  }
  return count;
}

function toolCallSignature(toolCall) {
  const name = toolCall.function?.name || toolCall.name;
  if (!name) return "";
  const args = parseToolArguments(toolCall.function?.arguments ?? toolCall.arguments);
  return `${name}:${stableStringify(args)}`;
}

function parseToolArguments(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function redactVerboseArgs(args) {
  const redacted = {};
  for (const [key, value] of Object.entries(args || {})) {
    if (typeof value === "string" && value.length > 120) {
      redacted[key] = `${value.slice(0, 120)}...(${value.length} chars)`;
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

function stableStringify(value) {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function quoteLog(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "\"\"";
  return JSON.stringify(text.length > 140 ? `${text.slice(0, 140)}...` : text);
}

function stringLength(value) {
  return typeof value === "string" ? value.length : 0;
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

function createConversationStore({
  backend,
  maxSize,
  jsonFilePath,
  dbFilePath,
  logger,
}) {
  const normalizedBackend = String(backend || "sqlite").toLowerCase();

  if (normalizedBackend === "json") {
    return new JsonConversationStore({
      maxSize,
      filePath: jsonFilePath,
      logger,
    });
  }

  if (normalizedBackend !== "sqlite") {
    logger.warn?.(
      `[state] unknown backend "${backend}", trying sqlite and falling back to json if needed`,
    );
  }

  try {
    return new SqliteConversationStore({
      maxSize,
      dbFilePath,
      jsonFilePath,
      logger,
    });
  } catch (error) {
    logger.warn?.(
      `[state] sqlite store unavailable (${error.message}); falling back to json`,
    );
    return new JsonConversationStore({
      maxSize,
      filePath: jsonFilePath,
      logger,
    });
  }
}

class SqliteConversationStore {
  constructor({ maxSize, dbFilePath, jsonFilePath, logger }) {
    const { DatabaseSync } = require("node:sqlite");
    this.maxSize = maxSize;
    this.dbFilePath = path.resolve(
      process.cwd(),
      dbFilePath || ".lindy2api-state.sqlite",
    );
    this.jsonFilePath = path.resolve(
      process.cwd(),
      jsonFilePath || ".lindy2api-state.json",
    );
    this.logger = logger;
    fs.mkdirSync(path.dirname(this.dbFilePath), { recursive: true });
    this.db = new DatabaseSync(this.dbFilePath);
    this.initialize();
    this.importJsonState();
    this.prune();
    this.logger.info?.(
      `[state] sqlite store ready mappings=${this.count()} file=${this.dbFilePath}`,
    );
  }

  initialize() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS state_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key_hash TEXT,
        session_source TEXT NOT NULL DEFAULT 'none',
        session_explicit INTEGER NOT NULL DEFAULT 0,
        tool_adapter_version INTEGER,
        model TEXT,
        task_sub_task_id TEXT NOT NULL UNIQUE,
        task_sub_task_node_id TEXT NOT NULL,
        task_json TEXT NOT NULL,
        last_assistant_event_id TEXT,
        history_length INTEGER NOT NULL DEFAULT 0,
        history_signatures_json TEXT NOT NULL,
        history_json TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_session
        ON conversations(session_key_hash, last_used_at);
      CREATE INDEX IF NOT EXISTS idx_conversations_last_used
        ON conversations(last_used_at);
    `);
  }

  find({ session, messages, toolAdapterVersion, touch = true }) {
    const sessionKeyHash = sessionKeyToHash(session);
    if (sessionKeyHash) {
      const rows = this.db
        .prepare(
          `SELECT * FROM conversations
           WHERE session_key_hash = ?
           ORDER BY last_used_at DESC`,
        )
        .all(sessionKeyHash);
      const bySession = rows
        .map(rowToStateItem)
        .find((item) => matchesToolAdapterVersion(item, toolAdapterVersion));
      if (bySession) {
        if (touch) this.touch(bySession.id);
        return bySession;
      }
    }

    const incomingSignatures = (messages || []).map(messageSignature);
    const rows = this.db
      .prepare(
        `SELECT * FROM conversations
         ORDER BY history_length DESC, last_used_at DESC
         LIMIT ?`,
      )
      .all(Math.max(this.maxSize, 1));
    let best = null;

    for (const row of rows) {
      const item = rowToStateItem(row);
      if (!matchesToolAdapterVersion(item, toolAdapterVersion)) continue;
      if (!isSignaturePrefix(item.historySignatures, incomingSignatures)) continue;
      if (!best || item.historyLength > best.historyLength) {
        best = item;
      }
    }

    if (best) {
      if (touch) this.touch(best.id);
    }
    return best;
  }

  findBySession(session, toolAdapterVersion = null, touch = false) {
    const sessionKeyHash = sessionKeyToHash(session);
    if (!sessionKeyHash) return null;

    const rows = this.db
      .prepare(
        `SELECT * FROM conversations
         WHERE session_key_hash = ?
         ORDER BY last_used_at DESC`,
      )
      .all(sessionKeyHash);
    const item = rows
      .map(rowToStateItem)
      .find((candidate) => matchesToolAdapterVersion(candidate, toolAdapterVersion));
    if (item && touch) this.touch(item.id);
    return item || null;
  }

  list() {
    return this.db
      .prepare(
        `SELECT * FROM conversations
         ORDER BY last_used_at DESC`,
      )
      .all()
      .map(rowToStateItem)
      .filter(Boolean);
  }

  upsert(nextItem) {
    const sessionKeyHash = sessionKeyToHash(nextItem.session);
    const historySignatures = nextItem.history.map(messageSignature);
    const now = Date.now();
    const existing = this.findExisting({
      sessionKeyHash,
      subTaskId: nextItem.task.subTaskId,
    });
    const item = {
      id: existing?.id || null,
      sessionKeyHash,
      sessionSource: nextItem.session?.source || "none",
      sessionExplicit: Boolean(nextItem.session?.explicit),
      toolAdapterVersion: nextItem.toolAdapterVersion || null,
      model: nextItem.model || null,
      task: nextItem.task,
      lastAssistantEventId: nextItem.lastAssistantEventId,
      historyLength: historySignatures.length,
      historySignatures,
      history: nextItem.history || [],
      createdAt: existing?.created_at || now,
      lastUsedAt: now,
    };

    this.writeItem(item);
    this.prune();
  }

  findExisting({ sessionKeyHash, subTaskId }) {
    if (sessionKeyHash) {
      return this.db
        .prepare(
          `SELECT id, created_at, last_used_at FROM conversations
           WHERE task_sub_task_id = ? OR session_key_hash = ?
           ORDER BY last_used_at DESC
           LIMIT 1`,
        )
        .get(subTaskId, sessionKeyHash);
    }

    return this.db
      .prepare(
        `SELECT id, created_at, last_used_at FROM conversations
         WHERE task_sub_task_id = ?
         LIMIT 1`,
      )
      .get(subTaskId);
  }

  writeItem(item) {
    const values = [
      item.sessionKeyHash,
      item.sessionSource,
      item.sessionExplicit ? 1 : 0,
      item.toolAdapterVersion,
      item.model,
      item.task.subTaskId,
      item.task.subTaskNodeId,
      JSON.stringify(item.task),
      item.lastAssistantEventId || null,
      item.historyLength,
      JSON.stringify(item.historySignatures),
      JSON.stringify(item.history || []),
      item.createdAt,
      item.lastUsedAt,
    ];

    if (item.id) {
      this.db
        .prepare(
          `UPDATE conversations
           SET session_key_hash = ?,
               session_source = ?,
               session_explicit = ?,
               tool_adapter_version = ?,
               model = ?,
               task_sub_task_id = ?,
               task_sub_task_node_id = ?,
               task_json = ?,
               last_assistant_event_id = ?,
               history_length = ?,
               history_signatures_json = ?,
               history_json = ?,
               created_at = ?,
               last_used_at = ?
           WHERE id = ?`,
        )
        .run(...values, item.id);
      return;
    }

    this.db
      .prepare(
        `INSERT INTO conversations (
          session_key_hash,
          session_source,
          session_explicit,
          tool_adapter_version,
          model,
          task_sub_task_id,
          task_sub_task_node_id,
          task_json,
          last_assistant_event_id,
          history_length,
          history_signatures_json,
          history_json,
          created_at,
          last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...values);
  }

  touch(id) {
    this.db
      .prepare("UPDATE conversations SET last_used_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  updateTask(subTaskId, task) {
    if (!subTaskId || !task) return 0;
    const result = this.db
      .prepare(
        `UPDATE conversations
         SET task_json = ?
         WHERE task_sub_task_id = ?`,
      )
      .run(JSON.stringify(task), subTaskId);
    return Number(result?.changes || 0);
  }

  delete(identifier) {
    const key = String(identifier ?? "").trim();
    if (!key) return 0;

    const numericId = /^\d+$/.test(key) ? Number(key) : -1;
    const result = this.db
      .prepare(
        `DELETE FROM conversations
         WHERE id = ?
            OR task_sub_task_id = ?
            OR session_key_hash = ?`,
      )
      .run(numericId, key, key);
    return Number(result?.changes || 0);
  }

  clear() {
    const result = this.db.prepare("DELETE FROM conversations").run();
    return Number(result?.changes || 0);
  }

  prune() {
    const maxSize = Math.max(Number(this.maxSize || 100), 1);
    this.db
      .prepare(
        `DELETE FROM conversations
         WHERE id NOT IN (
           SELECT id FROM conversations
           ORDER BY last_used_at DESC
           LIMIT ?
         )`,
      )
      .run(maxSize);
  }

  count() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM conversations")
      .get();
    return Number(row?.count || 0);
  }

  importJsonState() {
    const importKey = `json-import:${this.jsonFilePath}:v${STATE_VERSION}`;
    const alreadyImported = this.db
      .prepare("SELECT value FROM state_meta WHERE key = ?")
      .get(importKey);
    if (alreadyImported || !fs.existsSync(this.jsonFilePath)) return;

    const items = readJsonStateItems(this.jsonFilePath, this.logger);
    let imported = 0;
    for (const item of items) {
      const existing = this.findExisting({
        sessionKeyHash: item.sessionKeyHash,
        subTaskId: item.task.subTaskId,
      });
      this.writeItem({
        ...item,
        id: existing?.id || null,
        createdAt: existing?.created_at || item.createdAt,
        lastUsedAt: Math.max(existing?.last_used_at || 0, item.lastUsedAt),
      });
      imported += 1;
    }

    this.db
      .prepare("INSERT OR REPLACE INTO state_meta (key, value) VALUES (?, ?)")
      .run(importKey, new Date().toISOString());

    if (imported > 0) {
      this.logger.info?.(
        `[state] imported ${imported} json mapping(s) from ${this.jsonFilePath}`,
      );
    }
  }
}

class JsonConversationStore {
  constructor({ maxSize, filePath, logger }) {
    this.maxSize = maxSize;
    this.filePath = path.resolve(process.cwd(), filePath || ".lindy2api-state.json");
    this.logger = logger;
    this.items = [];
    this.load();
  }

  find({ session, messages, toolAdapterVersion, touch = true }) {
    const sessionKeyHash = sessionKeyToHash(session);
    if (sessionKeyHash) {
      const bySession = this.items.find((item) => {
        return (
          item.sessionKeyHash === sessionKeyHash &&
          matchesToolAdapterVersion(item, toolAdapterVersion)
        );
      });
      if (bySession) {
        if (touch) bySession.lastUsedAt = Date.now();
        return bySession;
      }
    }

    let best = null;
    const incomingSignatures = (messages || []).map(messageSignature);

    for (const item of this.items) {
      if (!matchesToolAdapterVersion(item, toolAdapterVersion)) continue;
      if (!isSignaturePrefix(item.historySignatures, incomingSignatures)) continue;
      if (!best || item.historyLength > best.historyLength) {
        best = item;
      }
    }

    if (best) {
      if (touch) best.lastUsedAt = Date.now();
    }
    return best;
  }

  findBySession(session, toolAdapterVersion = null, touch = false) {
    const sessionKeyHash = sessionKeyToHash(session);
    if (!sessionKeyHash) return null;

    const item = this.items.find((candidate) => {
      return (
        candidate.sessionKeyHash === sessionKeyHash &&
        matchesToolAdapterVersion(candidate, toolAdapterVersion)
      );
    });
    if (item && touch) {
      item.lastUsedAt = Date.now();
      this.save();
    }
    return item || null;
  }

  list() {
    return [...this.items].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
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
      model: nextItem.model || null,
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

  updateTask(subTaskId, task) {
    const item = this.items.find((candidate) => candidate.task.subTaskId === subTaskId);
    if (!item) return 0;
    item.task = task;
    this.save();
    return 1;
  }

  delete(identifier) {
    const key = String(identifier ?? "").trim();
    if (!key) return 0;

    const before = this.items.length;
    this.items = this.items.filter((item) => {
      return item.task.subTaskId !== key && item.sessionKeyHash !== key;
    });
    const deleted = before - this.items.length;
    if (deleted > 0) this.save();
    return deleted;
  }

  clear() {
    const deleted = this.items.length;
    this.items = [];
    if (deleted > 0) this.save();
    return deleted;
  }

  load() {
    this.items = readJsonStateItems(this.filePath, this.logger);
    this.prune();
    if (this.items.length > 0) {
      this.logger.info?.(
        `[state] loaded ${this.items.length} conversation mapping(s) from ${this.filePath}`,
      );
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

function rowToStateItem(row) {
  return normalizeStateItem({
    id: row.id,
    sessionKeyHash: row.session_key_hash || null,
    sessionSource: row.session_source || "sqlite",
    sessionExplicit: Boolean(row.session_explicit),
    toolAdapterVersion:
      row.tool_adapter_version == null ? null : Number(row.tool_adapter_version),
    model: row.model || null,
    task: safeJsonParse(row.task_json, {}),
    lastAssistantEventId: row.last_assistant_event_id || null,
    historyLength: Number(row.history_length || 0),
    historySignatures: safeJsonParse(row.history_signatures_json, []),
    history: safeJsonParse(row.history_json, []),
    createdAt: Number(row.created_at || Date.now()),
    lastUsedAt: Number(row.last_used_at || Date.now()),
  });
}

function readJsonStateItems(filePath, logger) {
  if (!fs.existsSync(filePath)) return [];

  try {
    const json = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (json.version !== STATE_VERSION) {
      logger.info?.(
        `[state] ignoring old state version ${json.version ?? "unknown"} from ${filePath}`,
      );
      return [];
    }

    return (Array.isArray(json.items) ? json.items : [])
      .map(normalizeStateItem)
      .filter(Boolean);
  } catch (error) {
    logger.warn?.(`[state] could not load ${filePath}: ${error.message}`);
    return [];
  }
}

function normalizeStateItem(item) {
  if (
    !item?.task?.subTaskId ||
    !item?.task?.subTaskNodeId ||
    !Array.isArray(item.historySignatures)
  ) {
    return null;
  }

  return {
    id: item.id || null,
    sessionKeyHash: item.sessionKeyHash || null,
    sessionSource: item.sessionSource || "legacy",
    sessionExplicit: Boolean(item.sessionExplicit),
    toolAdapterVersion: item.toolAdapterVersion || null,
    model: item.model || null,
    task: item.task,
    lastAssistantEventId: item.lastAssistantEventId || null,
    historyLength: Number(item.historyLength || item.historySignatures.length),
    historySignatures: item.historySignatures,
    history: Array.isArray(item.history) ? item.history : [],
    createdAt: Number(item.createdAt || Date.now()),
    lastUsedAt: Number(item.lastUsedAt || Date.now()),
  };
}

function safeJsonParse(text, fallback) {
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text);
    return parsed ?? fallback;
  } catch {
    return fallback;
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
