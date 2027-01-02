// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module definition for `@roost/agent-command`.
 * Pipeline: inbound event -> access lists -> command / group switch / trigger
 * -> per-scope serial queue -> user append -> history read -> prompt assembly
 * -> ai.chat (optional internal stream collection) -> assistant append ->
 * Markdown downgrade -> length split -> paced adapter.send.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import {
  CONTRACTS,
  type AdapterBot,
  type AdapterCapabilities,
  type AiChatService,
  type AttachmentResolveService,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type Message,
  type SessionAppendInput,
  type SessionEntry,
  type SessionOrigin,
  type SessionService,
  type StorageKvService,
} from "@roost/sdk";
import { buildReplyMessage, splitReply, toPlainText, truncateReply } from "@roost/agent-core";
import { resolveConfig, type AgentCommandConfig, type ResolvedConfig } from "./config.js";
import { resolveTurnParts, type ReleasableResolver } from "./attachments.js";
import { decideTrigger, type TriggerResult } from "./trigger.js";
import { checkAccess, createGroupSwitchStore, isPrivileged, type ActorIdentity, type GroupSwitchStore, type GroupSwitchTarget } from "./access.js";
import { buildChatMessages, buildSourceContext, resolveMessageScope } from "./context.js";
import { executeCommand, parseCommand, type CommandContext, type CommandName } from "./commands.js";
import { isCleanupOnlyText } from "@roost/face-markup";
import { createLogSink, createMetrics, summarizeError, type AgentCommandMetrics, type LogSink } from "./metrics.js";
export const SERVICE_NAME = "agent-command";
export const METRICS_SERVICE = "agent-command.metrics@1";
export const AGENT_SERVICE = "agent@1";
export const MESSAGE_DELIVERED_EVENT = "message.delivered";
export interface AgentCommandService {
  readonly name: string;
  readonly version: string;
  readonly metrics: AgentCommandMetrics;
  resolveScope(message: Message): string;
  whenIdle(): Promise<void>;
}
interface ReplyEndpoint {
  message: Message;
  adapter: AdapterBot;
  capabilities: AdapterCapabilities | undefined;
  scopeId: string;
}
interface TurnContext extends ReplyEndpoint {
  trigger: TriggerResult;
  session: SessionService;
  ai: AiChatService;
}
interface DeliveryRequest {
  text: string;
  source: Message;
  adapter: AdapterBot;
  capabilities: AdapterCapabilities | undefined;
  scopeId: string;
  quote: boolean;
}
type DeliveryStatus = "sent" | "failed" | "dropped" | "empty";
interface DeliveryResult {
  delivered: boolean;
  deliveredChunks: number;
  totalChunks: number;
  status: DeliveryStatus;
  /** Semantic text actually delivered across all chunks (063); set on success. */
  content?: string;
}
interface ResolvedEndpoint {
  adapter: AdapterBot;
  capabilities: AdapterCapabilities | undefined;
}
interface CommandInvocation {
  message: Message;
  scopeId: string;
  commandText: string;
  privileged: boolean;
}
interface CleanupDisposers {
  off: () => void;
  removeMetrics: () => void;
  removeAgent: () => void;
}
interface ChunkContext {
  request: DeliveryRequest;
  chunk: string;
  index: number;
  total: number;
}
interface DropContext {
  request: DeliveryRequest;
  index: number;
  total: number;
  event: string;
  error?: unknown;
}
function hasTemplatePlaceholder(template: string): boolean { return template.includes("{platform}") || template.includes("{botId}"); }
function substituteTemplate(input: { template: string; platform: string; botId: string }): string {
  return input.template.split("{platform}").join(input.platform).split("{botId}").join(input.botId);
}
function effectiveMaxTextLen(config: ResolvedConfig, capabilities: AdapterCapabilities | undefined): number {
  const capValue = capabilities?.maxTextLen;
  const capMax = typeof capValue === "number" && capValue > 0 ? Math.floor(capValue) : 2000;
  const configured = config.output.maxTextLen;
  return typeof configured === "number" && configured > 0 ? Math.min(configured, capMax) : capMax;
}
const actorOf = (message: Message): ActorIdentity => ({ id: message.sender?.id ?? "", platform: message.platform });
const switchTargetOf = (message: Message): GroupSwitchTarget => ({ platform: message.platform, botAccount: message.botId, channelId: message.channel.id });
const isPrivateMessage = (message: Message): boolean => message.channel?.type === "private";
function shouldQuoteChunk(input: { source: Message; quote: boolean; index: number }): boolean {
  const isGroup = input.source.channel?.type === "group";
  const hasSourceId = typeof input.source.id === "string" && input.source.id.length > 0;
  if (isGroup && hasSourceId) return true;
  return input.quote && input.index === 0;
}
const originOf = (message: Message): SessionOrigin => ({ platform: message.platform, botAccount: message.botId, channelId: message.channel.id, senderId: message.sender?.id });
function pickModel(input: { result: ChatResponse; configured: string | undefined }): string | null {
  if (input.result.model !== undefined) return input.result.model;
  return input.configured ?? null;
}

/** Actual delivered content reported by rendering adapters (063); else the chunk. */
function deliveredContentOf(sent: unknown, fallback: string): string {
  const content = (sent as { content?: unknown } | undefined)?.content;
  return typeof content === "string" && content.length > 0 ? content : fallback;
}
class AgentCommandRuntime {
  private readonly ctx: Context;
  private readonly config: ResolvedConfig;
  private readonly metrics: AgentCommandMetrics;
  private readonly log: LogSink;
  private readonly switchStore: GroupSwitchStore;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly tails = new Set<Promise<void>>();
  private readonly lastSendAt = new Map<string, number>();
  private disposed = false;
  private cleaned = false;
  constructor(ctx: Context, config: ResolvedConfig) {
    this.ctx = ctx;
    this.config = config;
    this.metrics = createMetrics();
    this.log = createLogSink(config.logger, config.secrets);
    this.switchStore = createGroupSwitchStore({
      kv: () => ctx.get<StorageKvService>(CONTRACTS.storageKv),
      namespace: config.namespace,
      defaultEnabled: config.groupDefaultEnabled,
      warn: (event, fields) => this.log(event, fields),
    });
  }
  /** Install atomically: provide services, then subscribe; failures roll back in reverse. */
  start(): () => void {
    const agentService: AgentCommandService = {
      name: SERVICE_NAME,
      version: "0.1.0",
      metrics: this.metrics,
      resolveScope: (message) => resolveMessageScope(message, this.config.scopePolicy),
      whenIdle: () => this.whenIdle(),
    };
    const rollback: Array<() => void> = [];
    try {
      rollback.push(this.ctx.provide(METRICS_SERVICE, this.metrics));
      rollback.push(this.ctx.provide(AGENT_SERVICE, agentService));
      rollback.push(this.ctx.on("message.received", (raw) => this.onMessage(raw)));
    } catch (error) {
      for (const dispose of rollback.reverse()) dispose();
      throw error;
    }
    const [removeMetrics, removeAgent, off] = rollback as [() => void, () => void, () => void];
    return () => this.cleanup({ off, removeMetrics, removeAgent });
  }
  private cleanup(disposers: CleanupDisposers): void {
    if (this.cleaned) return;
    this.cleaned = true;
    this.disposed = true;
    disposers.off();
    disposers.removeMetrics();
    disposers.removeAgent();
    this.queues.clear();
    this.tails.clear();
    this.lastSendAt.clear();
  }
  private async whenIdle(): Promise<void> {
    while (this.tails.size > 0) await Promise.allSettled([...this.tails]);
  }
  private onMessage(raw: unknown): void {
    if (this.disposed) return;
    this.metrics.inc("received");
    const message = raw as Message;
    if (!message || typeof message !== "object") { this.metrics.incIgnored("invalid"); return; }
    try {
      const scopeId = resolveMessageScope(message, this.config.scopePolicy);
      this.enqueue(scopeId, () => this.handleMessage(message, scopeId));
    } catch (error) {
      this.metrics.incIgnored("invalid");
      this.log("error", { op: "scope", error: summarizeError(error, this.config.secrets) });
    }
  }
  private enqueue(scopeId: string, task: () => Promise<void>): void {
    const previous = this.queues.get(scopeId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(() => undefined, (error) => {
      this.log("task-error", { scopeId, error: summarizeError(error, this.config.secrets) });
    });
    this.queues.set(scopeId, tail);
    this.tails.add(tail);
    void tail.finally(() => {
      this.tails.delete(tail);
      if (this.queues.get(scopeId) === tail) this.queues.delete(scopeId);
    });
  }
  private ignore(input: { reason: string; message: Message }): void {
    this.metrics.incIgnored(input.reason);
    this.log("ignored", { messageId: input.message.id, reason: input.reason });
  }
  private resolveAdapter(message: Message): AdapterBot | undefined {
    const platform = message.platform;
    const botId = typeof message.botId === "string" ? message.botId : "";
    const configured = this.config.adapterService;
    if (configured) {
      const name = hasTemplatePlaceholder(configured) ? substituteTemplate({ template: configured, platform, botId }) : configured;
      return this.ctx.get<AdapterBot>(name);
    }
    if (botId.length > 0) {
      const accountAdapter = this.ctx.get<AdapterBot>(`adapter.${platform}.${botId}@1`);
      if (accountAdapter) return accountAdapter;
    }
    return this.ctx.get<AdapterBot>(`adapter.${platform}@1`);
  }
  private resolveCapabilities(message: Message): AdapterCapabilities | undefined {
    const platform = message.platform;
    const botId = typeof message.botId === "string" ? message.botId : "";
    const configured = this.config.capabilitiesService;
    if (configured) {
      const name = hasTemplatePlaceholder(configured) ? substituteTemplate({ template: configured, platform, botId }) : configured;
      return this.ctx.get<AdapterCapabilities>(name);
    }
    if (botId.length > 0) {
      const accountCapabilities = this.ctx.get<AdapterCapabilities>(`adapter.${platform}.${botId}.capabilities@1`);
      if (accountCapabilities) return accountCapabilities;
    }
    return this.ctx.get<AdapterCapabilities>(`adapter.${platform}.capabilities@1`);
  }
  private resolveEndpoint(message: Message): ResolvedEndpoint | undefined {
    const adapter = this.resolveAdapter(message);
    if (!adapter) {
      this.ignore({ reason: "no-adapter", message });
      this.log("no-adapter", { messageId: message.id, platform: message.platform });
      return undefined;
    }
    const botId = typeof message.botId === "string" ? message.botId : "";
    if (botId.length > 0 && adapter.id !== botId) {
      this.ignore({ reason: "adapter-account-mismatch", message });
      return undefined;
    }
    return { adapter, capabilities: this.resolveCapabilities(message) };
  }
  private async handleMessage(message: Message, scopeId: string): Promise<void> {
    if (this.disposed) {
      this.ignore({ reason: "disposed", message });
      return;
    }
    const access = checkAccess(message, this.config.access);
    if (!access.allowed) {
      this.ignore({ reason: access.reason ?? "access", message });
      return;
    }
    const trigger = decideTrigger(message, this.config.trigger, { id: message.botId });
    if (trigger.reason === "command") {
      const privileged = isPrivileged(actorOf(message), this.config.access);
      await this.handleCommand({ message, scopeId, commandText: trigger.content, privileged });
      return;
    }
    if (!(await this.groupAllowed(message))) {
      this.ignore({ reason: "group-disabled", message });
      return;
    }
    if (!trigger.triggered) {
      this.ignore({ reason: trigger.reason === "none" ? "not-triggered" : trigger.reason, message });
      return;
    }
    await this.triggerConversation(message, scopeId, trigger);
  }
  private async groupAllowed(message: Message): Promise<boolean> {
    if (isPrivateMessage(message)) return true;
    return this.switchStore.isEnabled(switchTargetOf(message));
  }
  private async triggerConversation(message: Message, scopeId: string, trigger: TriggerResult): Promise<void> {
    this.metrics.inc("triggered");
    this.log("triggered", { messageId: message.id, scopeId, reason: trigger.reason, contentLength: trigger.content.length });
    const resolved = this.resolveEndpoint(message);
    if (!resolved) return;
    const endpoint: ReplyEndpoint = { message, adapter: resolved.adapter, capabilities: resolved.capabilities, scopeId };
    if (trigger.content.length === 0) {
      await this.handleEmptyTrigger(endpoint);
      return;
    }
    const session = this.ctx.get<SessionService>(this.config.sessionService);
    if (!session) {
      await this.sendServiceError({ kind: "session", endpoint });
      return;
    }
    const ai = this.ctx.get<AiChatService>(this.config.aiService);
    if (!ai) {
      await this.sendServiceError({ kind: "ai", endpoint });
      return;
    }
    await this.runTurn({ ...endpoint, trigger, session, ai });
  }
  private async handleEmptyTrigger(endpoint: ReplyEndpoint): Promise<void> {
    if (this.config.emptyReply.length > 0) {
      await this.deliver({ text: this.config.emptyReply, source: endpoint.message, adapter: endpoint.adapter, capabilities: endpoint.capabilities, scopeId: endpoint.scopeId, quote: this.config.output.quote });
      return;
    }
    this.metrics.incIgnored("empty");
  }
  private async sendServiceError(input: { kind: "session" | "ai"; endpoint: ReplyEndpoint }): Promise<void> {
    if (input.kind === "session") this.metrics.inc("sessionErrors");
    else this.metrics.inc("modelErrors");
    this.log("error", { op: input.kind === "session" ? "session-missing" : "ai-missing", messageId: input.endpoint.message.id });
    await this.sendErrorReply(input.endpoint);
  }
  private async sendErrorReply(endpoint: ReplyEndpoint): Promise<void> {
    await this.deliver({ text: this.config.errorReply, source: endpoint.message, adapter: endpoint.adapter, capabilities: endpoint.capabilities, scopeId: endpoint.scopeId, quote: this.config.output.quote });
  }
  private userInput(turn: TurnContext): SessionAppendInput {
    return {
      role: "user",
      content: turn.trigger.content,
      segments: turn.message.segments,
      origin: originOf(turn.message),
      meta: { messageId: turn.message.id, trigger: turn.trigger.reason },
    };
  }
  private pendingUserEntry(turn: TurnContext): SessionEntry {
    return { id: `pending:${turn.message.id}:${turn.scopeId}`, scopeId: turn.scopeId, seq: 0, at: this.config.now(), ...this.userInput(turn) };
  }
  private async runTurn(turn: TurnContext): Promise<void> {
    try {
      const history = await this.readHistory(turn);
      if (!history) return;
      const messages = buildChatMessages(this.config.systemPrompt, history, this.pendingUserEntry(turn), {
        sourceContext: this.config.sourceContext.enabled ? buildSourceContext({ message: turn.message, template: this.config.sourceContext.template }) : undefined,
      });
      // Task 044: current-turn attachments become multimodal parts on the last
      // (current) user message only; history/storage/logs keep text placeholders.
      await this.attachTurnParts(turn, messages);
      if (this.disposed) {
        this.ignore({ reason: "disposed", message: turn.message });
        return;
      }
      const result = await this.callModel(turn, messages);
      await this.finishTurn(turn, result);
    } finally {
      // 062 #57-07: unclaimed inbound-attachment usages of this message are
      // released when the turn ends; archive-claimed usages are kept.
      this.releaseTurnUsages(turn);
    }
  }
  private async finishTurn(turn: TurnContext, result: ChatResponse | undefined): Promise<void> {
    if (result === undefined) return;
    if (this.disposed) {
      this.ignore({ reason: "disposed", message: turn.message });
      return;
    }
    if (result.content.trim().length === 0) {
      this.metrics.incIgnored("empty-model");
      return;
    }
    const formatted = this.formatReply({ content: result.content, capabilities: turn.capabilities });
    const delivery = await this.deliver({ text: formatted, source: turn.message, adapter: turn.adapter, capabilities: turn.capabilities, scopeId: turn.scopeId, quote: this.config.output.quote });
    if (!delivery.delivered) return;
    await this.appendTurn(turn, result, delivery.content);
  }
  private releaseTurnUsages(turn: TurnContext): void {
    const resolver = this.ctx.get<AttachmentResolveService>(CONTRACTS.attachmentResolve) as (AttachmentResolveService & ReleasableResolver) | undefined;
    if (resolver?.releaseMessageUsages === undefined) return;
    void resolver.releaseMessageUsages({ platform: turn.message.platform, botId: turn.message.botId, messageId: turn.message.id }).catch(() => undefined);
  }
  private async attachTurnParts(turn: TurnContext, messages: ChatMessage[]): Promise<void> {
    try {
      const resolved = await resolveTurnParts({ ctx: this.ctx, message: turn.message, config: this.config.attachments, log: this.log, messageId: turn.message.id });
      if (resolved === undefined) return;
      const current = messages[messages.length - 1];
      if (current === undefined || current.role !== "user") return;
      current.parts = resolved.parts;
      this.log("attachments-attached", { messageId: turn.message.id, images: resolved.images, files: resolved.files, unsupported: resolved.unsupported });
    } catch (error) {
      this.log("attachments-error", { messageId: turn.message.id, error: summarizeError(error, this.config.secrets) });
    }
  }
  private async appendTurn(turn: TurnContext, result: ChatResponse, deliveredContent?: string): Promise<void> {
    const assistant: SessionAppendInput = {
      role: "assistant",
      // 063: history records what was actually delivered when the adapter reports it.
      content: deliveredContent ?? result.content,
      origin: originOf(turn.message),
      meta: { model: pickModel({ result, configured: this.config.model }), finishReason: result.finishReason ?? null, trigger: turn.trigger.reason },
    };
    try {
      await turn.session.append(turn.scopeId, [this.userInput(turn), assistant]);
    } catch (error) {
      this.metrics.inc("sessionErrors");
      this.log("error", { op: "session-append-turn", messageId: turn.message.id, error: summarizeError(error, this.config.secrets) });
    }
  }
  private async readHistory(turn: TurnContext): Promise<SessionEntry[] | undefined> {
    try {
      return await turn.session.history(turn.scopeId, { maxMessages: this.config.maxMessages, maxChars: this.config.maxChars });
    } catch (error) {
      this.metrics.inc("sessionErrors");
      this.log("error", { op: "session-history", messageId: turn.message.id, error: summarizeError(error, this.config.secrets) });
      await this.sendErrorReply(turn);
      return undefined;
    }
  }
  private buildChatRequest(messages: ChatMessage[]): ChatRequest {
    const request: ChatRequest = { messages };
    if (this.config.model) request.model = this.config.model;
    if (this.config.stream) request.stream = true;
    return request;
  }
  private async callStream(ai: AiChatService, request: ChatRequest): Promise<ChatResponse> {
    let streamed = "";
    const response = await ai.chatStream(request, (delta) => { streamed += delta; });
    const result: ChatResponse = { content: response.content || streamed };
    if (response.model !== undefined) result.model = response.model;
    if (response.finishReason !== undefined) result.finishReason = response.finishReason;
    return result;
  }
  private async invokeModel(ai: AiChatService, request: ChatRequest): Promise<ChatResponse> {
    if (!this.config.stream) return ai.chat(request);
    return this.callStream(ai, request);
  }
  private async callModel(turn: TurnContext, messages: ChatMessage[]): Promise<ChatResponse | undefined> {
    this.metrics.inc("modelCalls");
    const started = this.config.now();
    try {
      const response = await this.invokeModel(turn.ai, this.buildChatRequest(messages));
      this.log("model-ok", { messageId: turn.message.id, scopeId: turn.scopeId, durationMs: this.config.now() - started, contentLength: response.content.length });
      return response;
    } catch (error) {
      this.metrics.inc("modelErrors");
      const secrets = turn.trigger.content.length > 0 ? [...this.config.secrets, turn.trigger.content] : this.config.secrets;
      this.log("model-error", { messageId: turn.message.id, scopeId: turn.scopeId, durationMs: this.config.now() - started, error: summarizeError(error, secrets) });
      if (!this.disposed) await this.sendErrorReply(turn);
      return undefined;
    }
  }
  private formatReply(input: { content: string; capabilities: AdapterCapabilities | undefined }): string {
    if (this.config.output.format === "markdown" && input.capabilities?.markdown === true) return input.content;
    return toPlainText(input.content);
  }
  private async handleCommand(invocation: CommandInvocation): Promise<void> {
    this.metrics.inc("commandHandled");
    const parsed = parseCommand(invocation.commandText);
    if (!parsed) {
      this.metrics.incIgnored("not-triggered");
      return;
    }
    const resolved = this.resolveEndpoint(invocation.message);
    if (!resolved) return;
    const reply = await this.runCommand({ name: parsed.name, invocation });
    if (reply === undefined) return;
    await this.deliver({ text: reply, source: invocation.message, adapter: resolved.adapter, capabilities: resolved.capabilities, scopeId: invocation.scopeId, quote: this.config.output.quote });
  }
  private async runCommand(input: { name: CommandName; invocation: CommandInvocation }): Promise<string | undefined> {
    const commandCtx: CommandContext = {
      message: input.invocation.message,
      scopeId: input.invocation.scopeId,
      privileged: input.invocation.privileged,
      isPrivate: isPrivateMessage(input.invocation.message),
      config: this.config,
      session: this.ctx.get<SessionService>(this.config.sessionService),
      switchStore: this.switchStore,
      metrics: this.metrics,
      logError: (operation, error) => this.log("error", { op: operation, error: summarizeError(error, this.config.secrets) }),
    };
    try {
      const result = await executeCommand(input.name, commandCtx);
      this.log("command", { messageId: input.invocation.message.id, scopeId: input.invocation.scopeId, command: input.name, privileged: input.invocation.privileged });
      return result.reply;
    } catch (error) {
      this.log("command-error", { messageId: input.invocation.message.id, command: input.name, error: summarizeError(error, this.config.secrets) });
      return undefined;
    }
  }
  private async pace(scopeId: string): Promise<void> {
    const interval = this.config.output.minIntervalMs;
    const last = this.lastSendAt.get(scopeId);
    if (interval <= 0 || last === undefined) return;
    const wait = interval - (this.config.now() - last);
    if (wait <= 0) return;
    this.metrics.inc("rateLimited");
    await this.config.sleep(wait);
  }
  private dropRemaining(context: DropContext): void {
    const remaining = context.total - context.index;
    this.metrics.inc("dropped", remaining);
    const fields: Record<string, unknown> = { messageId: context.request.source.id, scopeId: context.request.scopeId, remaining };
    if (context.event === "send-error") {
      fields.chunkIndex = context.index;
      fields.error = summarizeError(context.error, this.config.secrets);
    }
    this.log(context.event, fields);
  }
  private droppedChunk(context: ChunkContext): { outcome: "dropped" } {
    this.dropRemaining({ ...context, event: "send-dropped" });
    return { outcome: "dropped" };
  }
  private async sendChunk(context: ChunkContext): Promise<{ outcome: "sent" | "failed" | "dropped"; payload?: Record<string, unknown> }> {
    if (this.disposed) return this.droppedChunk(context);
    await this.pace(context.request.scopeId);
    if (this.disposed) return this.droppedChunk(context);
    const replyMessage = buildReplyMessage({
      source: context.request.source,
      botId: context.request.source.botId,
      text: context.chunk,
      quote: shouldQuoteChunk({ source: context.request.source, quote: context.request.quote, index: context.index }),
      id: this.config.uuid(),
      timestamp: this.config.now(),
    });
    try {
      const sent = await context.request.adapter.send(replyMessage);
      this.metrics.inc("sent");
      this.lastSendAt.set(context.request.scopeId, this.config.now());
      const payload = { platform: replyMessage.platform, botId: replyMessage.botId, scopeId: context.request.scopeId, channelType: replyMessage.channel.type, senderId: replyMessage.sender.id, senderRole: replyMessage.sender.role, externalId: sent?.id || replyMessage.id, content: deliveredContentOf(sent, context.chunk), timestamp: replyMessage.timestamp };
      return { outcome: "sent", payload };
    } catch (error) {
      this.metrics.inc("sendErrors");
      this.dropRemaining({ ...context, event: "send-error", error });
      return { outcome: "failed" };
    }
  }
  private async deliver(request: DeliveryRequest): Promise<DeliveryResult> {
    const empty: DeliveryResult = { delivered: false, deliveredChunks: 0, totalChunks: 0, status: "empty" };
    if (typeof request.text !== "string" || request.text.length === 0) return empty;
    const bounded = truncateReply(request.text, this.config.output.maxReplyChars);
    const split = splitReply(bounded, effectiveMaxTextLen(this.config, request.capabilities));
    // Never-sendable markup chunks sanitize to empty in every adapter and
    // would fail the batch, dropping the body; skip them first (R-004 §7).
    const chunks = split.filter((chunk) => !isCleanupOnlyText(chunk));
    if (chunks.length === 0) return empty;
    this.metrics.inc("replies"); this.metrics.inc("chunks", chunks.length);
    let sentCount = 0;
    const payloads: Array<Record<string, unknown>> = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const result = await this.sendChunk({ request, chunk: chunks[index]!, index, total: chunks.length });
      const outcome = result.outcome;
      if (outcome !== "sent") {
        this.metrics.inc("replyFailed");
        this.log("reply-failed", {
          messageId: request.source.id,
          scopeId: request.scopeId,
          deliveredChunks: sentCount,
          totalChunks: chunks.length,
          status: outcome,
        });
        return { delivered: false, deliveredChunks: sentCount, totalChunks: chunks.length, status: outcome };
      }
      if (result.payload) payloads.push(result.payload);
      sentCount += 1;
    }
    this.log("reply-sent", { messageId: request.source.id, scopeId: request.scopeId, chunks: sentCount });
    for (const payload of payloads) { try { this.ctx.emit(MESSAGE_DELIVERED_EVENT, payload); } catch { /* listener failures must not affect delivery */ } }
    return { delivered: true, deliveredChunks: sentCount, totalChunks: chunks.length, status: "sent", content: payloads.map((payload) => payload.content).join("") };
  }
}
export const agentCommandModule: ModuleDefinition<AgentCommandConfig> = {
  name: SERVICE_NAME,
  apply(rawCtx, rawConfig = {}) {
    const ctx = rawCtx as Context;
    const config = resolveConfig(rawConfig ?? {});
    return new AgentCommandRuntime(ctx, config).start();
  },
};
