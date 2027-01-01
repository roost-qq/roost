// SPDX-License-Identifier: MPL-2.0
/**
 * Shared runtime assembly (`createRoostRuntime`): host-node + SQLite storage +
 * built-in sessions + OpenAI-compatible provider + agent-command + local/QQ
 * adapters on one kernel context, with bounded readiness and reverse cleanup.
 */
import { createContext, type Context, type Fiber, type Kernel, type ModuleDefinition } from "@roost/kernel";
import { CONTRACTS, type AdapterBot, type Message } from "@roost/sdk";
import { attachNodeFileBackend, createNodeHostRuntime, type NodeHostRuntime } from "@roost/host-node";
import { filesStoreModule } from "@roost/filestore";
import { stickerGalleryModule } from "@roost/sticker-gallery";
import { storageSqliteModule } from "@roost/storage-sqlite";
import { sessionBuiltinModule } from "@roost/session-builtin";
import { messagesBuiltinModule } from "@roost/messages-builtin";
import { openAiCompatibleModule, type OpenAiCompatibleConfig } from "@roost/ai-provider-openai-compatible";
import {
  AGENT_SERVICE,
  agentCommandModule,
  type AgentCommandConfig,
  type AgentCommandService,
} from "@roost/agent-command";
import { qqOfficialModule, type QQOfficialOptions } from "@roost/adapter-qq-official";
import { localAdapterModule, type LocalAdapter, type LocalInboundInput } from "@roost/adapter-local";
import { redactSecrets } from "@roost/agent-core";
import {
  buildRuntimeSummary,
  loadRuntimeConfig,
  type AdapterId,
  type ResolvedRuntimeConfig,
  type RuntimeConfigOverrides,
  type RuntimeMode,
  type RuntimeConfigSummary,
} from "./config.js";
import { RuntimeError } from "./errors.js";

export const RUNTIME_DB_FILE = "roost.db";
export const LOCAL_ADAPTER_SERVICE = "adapter.local@1";
export const QQ_ADAPTER_SERVICE = "adapter.qq-official@1";

export interface RuntimeLocalBridge {
  adapter: LocalAdapter;
  send(input: LocalInboundInput): string;
  replies(listener: (message: Message) => void): () => void;
}

export interface RoostRuntimeStatus {
  ok: true;
  mode: RuntimeMode;
  state: "ready" | "disposed";
  summary: RuntimeConfigSummary;
  adapters: AdapterId[];
  fibers: string[];
}

export interface RoostRuntime {
  ctx: Context;
  kernel: Kernel;
  hostRuntime: NodeHostRuntime;
  config: ResolvedRuntimeConfig;
  summary: RuntimeConfigSummary;
  ready: Promise<void>;
  fibers: Fiber[];
  local?: RuntimeLocalBridge;
  dispose(): Promise<void>;
  whenIdle(): Promise<void>;
  status(): RoostRuntimeStatus;
}

export interface CreateRoostRuntimeOptions {
  config?: ResolvedRuntimeConfig;
  env?: Record<string, string | undefined>;
  mode?: RuntimeMode;
  overrides?: Partial<RuntimeConfigOverrides>;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: (line: string) => void;
  adapterModule?: ModuleDefinition<unknown>;
  adapterModules?: Partial<Record<AdapterId, ModuleDefinition<unknown>>>;
  adapterModuleConfigs?: Partial<Record<AdapterId, unknown>>;
  qqOptions?: Partial<QQOfficialOptions>;
  readyTimeoutMs?: number;
}

interface Deadline {
  remaining(): number;
  timeoutMs: number;
}

interface AssemblyHooks {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  fetchImpl: typeof fetch;
  logger: (line: string) => void;
  secrets: string[];
}

interface AdapterPlan {
  id: AdapterId;
  module: ModuleDefinition<unknown>;
  config: unknown;
}

interface AssemblyState {
  ctx: Kernel;
  hostRuntime: NodeHostRuntime;
  fibers: Fiber[];
  config: ResolvedRuntimeConfig;
  hooks: AssemblyHooks;
  options: CreateRoostRuntimeOptions;
  adapters: AdapterId[];
  dispose: () => Promise<void>;
}

function createDeadline(timeoutMs: number): Deadline {
  const started = Date.now();
  return {
    timeoutMs,
    remaining: () => Math.max(0, started + timeoutMs - Date.now()),
  };
}

async function bounded<T>(promise: Promise<T>, deadline: Deadline, label: string): Promise<T> {
  const remaining = deadline.remaining();
  if (remaining <= 0) throw new Error(`runtime ${label} timed out`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`runtime ${label} timed out after ${deadline.timeoutMs}ms`)), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function buildHooks(config: ResolvedRuntimeConfig, host: NodeHostRuntime["host"], options: CreateRoostRuntimeOptions): AssemblyHooks {
  const logger = options.logger ?? (() => {});
  const secrets = [config.ai.apiKey, ...(config.qq ? [config.qq.clientSecret] : [])].filter((item) => item.length > 0);
  return {
    now: options.now ?? (() => host.now()),
    sleep: options.sleepImpl ?? ((ms) => host.sleep(ms)),
    fetchImpl: options.fetchImpl ?? (host.fetch as unknown as typeof fetch),
    logger,
    secrets,
  };
}

function adapterServiceName(id: AdapterId): string {
  return id === "local" ? LOCAL_ADAPTER_SERVICE : QQ_ADAPTER_SERVICE;
}

function defaultAdapterConfig(plan: { id: AdapterId }, state: AssemblyState): unknown {
  if (plan.id === "local") {
    return { botId: state.config.chatBotId, now: state.hooks.now, logger: state.hooks.logger };
  }
  const qq = state.config.qq;
  if (!qq) throw new RuntimeError("ROOST-E-RUNTIME-002", "QQ adapter requires ROOST_QQ_APP_ID and ROOST_QQ_CLIENT_SECRET");
  const faceImages = state.options.qqOptions?.faceImages ?? state.config.faceImages.mode;
  const faceImageSize = state.options.qqOptions?.faceImageSize ?? state.config.faceImages.size;
  return {
    ...state.options.qqOptions,
    appId: qq.appId,
    clientSecret: qq.clientSecret,
    faceImages,
    faceImageSize,
  };
}

function defaultAdapterModule(id: AdapterId): ModuleDefinition<unknown> {
  return id === "local"
    ? (localAdapterModule as unknown as ModuleDefinition<unknown>)
    : (qqOfficialModule as unknown as ModuleDefinition<unknown>);
}

function adapterPlan(state: AssemblyState, id: AdapterId): AdapterPlan {
  const override = state.options.adapterModules?.[id]
    ?? (state.adapters.length === 1 ? state.options.adapterModule : undefined);
  const customConfig = state.options.adapterModuleConfigs?.[id];
  const config = customConfig !== undefined ? customConfig : defaultAdapterConfig({ id }, state);
  return { id, module: override ?? defaultAdapterModule(id), config };
}

function providerConfig(state: AssemblyState): OpenAiCompatibleConfig {
  const { ai } = state.config;
  return {
    baseUrl: ai.baseUrl,
    apiKey: ai.apiKey,
    model: ai.model,
    vision: ai.vision,
    ...(ai.timeoutMs === undefined ? {} : { timeoutMs: ai.timeoutMs }),
    ...(ai.maxRetries === undefined ? {} : { maxRetries: ai.maxRetries }),
    fetchImpl: state.hooks.fetchImpl,
    sleepImpl: state.hooks.sleep,
    now: state.hooks.now,
  };
}

function agentConfig(state: AssemblyState): AgentCommandConfig {
  return {
    aiService: CONTRACTS.aiChat,
    sessionService: CONTRACTS.session,
    model: state.config.ai.model,
    groupDefaultEnabled: state.config.groupDefaultEnabled,
    ...(state.config.systemPrompt === undefined ? {} : { systemPrompt: state.config.systemPrompt }),
    access: { owners: [...state.config.owners], admins: [...state.config.admins] },
    secrets: [...state.hooks.secrets],
    logger: state.hooks.logger,
    now: state.hooks.now,
    sleep: state.hooks.sleep,
  };
}

function mountModules(state: AssemblyState): void {
  const { ctx, hostRuntime } = state;
  ctx.provide(CONTRACTS.host, attachNodeFileBackend(hostRuntime.host));
  ctx.effect(() => () => hostRuntime.closeAll());
  state.fibers.push(ctx.plugin(storageSqliteModule, { file: RUNTIME_DB_FILE }));
  state.fibers.push(ctx.plugin(filesStoreModule, {}));
  state.fibers.push(ctx.plugin(sessionBuiltinModule, { file: RUNTIME_DB_FILE }));
  if (state.config.messages.archive !== "off") {
    state.fibers.push(
      ctx.plugin(messagesBuiltinModule, {
        file: RUNTIME_DB_FILE,
        retentionDays: state.config.messages.retentionDays,
        maxEntries: state.config.messages.maxEntries,
        logger: state.hooks.logger,
        secrets: [...state.hooks.secrets],
      }),
    );
  }
  state.fibers.push(ctx.plugin(openAiCompatibleModule, providerConfig(state)));
  state.fibers.push(ctx.plugin(agentCommandModule, agentConfig(state)));
  if (state.config.stickerGallery.mode === "auto") {
    state.fibers.push(ctx.plugin(stickerGalleryModule, {
      mode: "auto",
      limits: {
        maxPerHour: state.config.stickerGallery.maxPerHour,
        maxEntries: state.config.stickerGallery.maxEntries,
      },
      logger: state.hooks.logger,
    }));
  }
  for (const id of state.adapters) {
    const plan = adapterPlan(state, id);
    state.fibers.push(ctx.plugin(plan.module, plan.config));
  }
}

async function awaitReady(state: AssemblyState, timeoutMs: number): Promise<void> {
  const deadline = createDeadline(timeoutMs);
  await bounded(Promise.all(state.fibers.map((fiber) => fiber.ready)), deadline, "module startup");
  for (const id of state.adapters) {
    const serviceName = adapterServiceName(id);
    const bot = state.ctx.get<AdapterBot & { ready?: Promise<unknown> }>(serviceName);
    if (!bot) throw new Error(`runtime adapter ${id} did not provide ${serviceName}`);
    if (bot.ready) await bounded(Promise.resolve(bot.ready), deadline, `${id} adapter ready`);
  }
}

function buildLocalBridge(ctx: Kernel): RuntimeLocalBridge | undefined {
  const adapter = ctx.get<LocalAdapter>(LOCAL_ADAPTER_SERVICE);
  if (!adapter) return undefined;
  return {
    adapter,
    send: (input) => adapter.emitInbound(input).id,
    replies: (listener) => adapter.onSend(listener),
  };
}

function createDispose(ctx: Kernel, hostRuntime: NodeHostRuntime): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (!pending) {
      pending = (async () => {
        try {
          await ctx.dispose();
        } finally {
          hostRuntime.closeAll();
        }
      })();
    }
    return pending;
  };
}

function buildRuntimeApi(state: AssemblyState, dispose: () => Promise<void>, isDisposed: () => boolean): RoostRuntime {
  const summary = buildRuntimeSummary({ config: state.config, dataDir: state.hostRuntime.host.dataDir });
  const config: ResolvedRuntimeConfig = { ...state.config, summary };
  const local = buildLocalBridge(state.ctx);
  return {
    ctx: state.ctx,
    kernel: state.ctx,
    hostRuntime: state.hostRuntime,
    config,
    summary,
    ready: Promise.resolve(),
    fibers: [...state.fibers],
    ...(local === undefined ? {} : { local }),
    dispose,
    async whenIdle(): Promise<void> {
      const agent = state.ctx.get<AgentCommandService>(AGENT_SERVICE);
      if (agent) await agent.whenIdle();
    },
    status(): RoostRuntimeStatus {
      return {
        ok: true,
        mode: config.mode,
        state: isDisposed() ? "disposed" : "ready",
        summary,
        adapters: [...config.adapters],
        fibers: state.ctx.fibers.map((fiber) => fiber.name),
      };
    },
  };
}

export async function createRoostRuntime(options: CreateRoostRuntimeOptions): Promise<RoostRuntime> {
  const config = options.config
    ?? loadRuntimeConfig({ env: options.env ?? {}, mode: options.mode ?? "local", overrides: options.overrides });
  const hostRuntime = createNodeHostRuntime({ dataDir: config.dataDir });
  const ctx = createContext();
  let disposed = false;
  const baseDispose = createDispose(ctx, hostRuntime);
  const dispose = async (): Promise<void> => {
    disposed = true;
    await baseDispose();
  };
  const hooks = buildHooks(config, hostRuntime.host, options);
  const adapters = [...config.adapters];
  const state: AssemblyState = { ctx, hostRuntime, fibers: [], config, hooks, options, adapters, dispose };
  try {
    mountModules(state);
    const timeoutMs = options.readyTimeoutMs ?? config.readyTimeoutMs;
    await awaitReady(state, timeoutMs);
    return buildRuntimeApi(state, dispose, () => disposed);
  } catch (error) {
    await dispose().catch(() => {});
    if (error instanceof RuntimeError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new RuntimeError("ROOST-E-RUNTIME-003", `runtime startup failed: ${redactSecrets(message, hooks.secrets)}`);
  }
}
