// SPDX-License-Identifier: MPL-2.0
import { createContext, type ModuleDefinition } from "@roost/kernel";
import { renderFaceSegmentText } from "@roost/face-markup";
import { qqOfficialModule, type QQOfficialOptions } from "@roost/adapter-qq-official";
const ADAPTER_SERVICE = "adapter.qq-official@1";
const ECHO_PLATFORM = "qq-official";
export const DEFAULT_ECHO_READY_TIMEOUT_MS = 15_000;
/** Structural mirror of `@roost/sdk` Message so the CLI needs no extra workspace dependency. */
export interface Message {
  id: string;
  platform: string;
  botId: string;
  channel: { id: string; type: "group" | "private" | "channel" };
  sender: { id: string; role?: "owner" | "admin" | "member" };
  segments: Array<{ type: string; [key: string]: unknown }>;
  timestamp: number;
}
interface EchoBot {
  send(message: Message): Promise<{ id: string }>;
  ready?: Promise<unknown>;
}
export interface EchoOptions {
  appId: string;
  clientSecret: string;
  module?: ModuleDefinition<QQOfficialOptions>;
  logger?: (line: string) => void;
  /** Milliseconds to wait for module activation and gateway READY (default 15000). */
  readyTimeoutMs?: number;
}
export interface CreateEchoModuleOptions {
  appId: string;
  logger?: (line: string) => void;
  now?: () => number;
}
export function buildEchoReply(message: Message, appId: string, now: () => number = Date.now): Message {
  const parts: string[] = [];
  for (const segment of message.segments) {
    if (segment.type === "text" || segment.type === "markdown") {
      if (typeof segment.text === "string") parts.push(segment.text);
      continue;
    }
    if (segment.type === "face") parts.push(renderFaceSegmentText(segment));
  }
  return {
    id: globalThis.crypto.randomUUID(),
    platform: ECHO_PLATFORM,
    botId: appId,
    channel: { ...message.channel },
    sender: { id: "bot", role: "owner" },
    segments: [{ type: "text", text: parts.join("") }],
    timestamp: now(),
  };
}
function isEchoSource(message: Message, appId: string): boolean {
  if (appId.length === 0) return false;
  if (message.platform !== ECHO_PLATFORM) return false;
  return message.botId === appId;
}
export function createEchoModule(options: CreateEchoModuleOptions): ModuleDefinition {
  const logger = options.logger ?? (() => {});
  const now = options.now ?? Date.now;
  return {
    name: "echo",
    apply(ctx) {
      ctx.on("message.received", (message) => {
        const inbound = message as Message;
        if (!isEchoSource(inbound, options.appId)) return;
        const bot = ctx.get<EchoBot>(ADAPTER_SERVICE);
        if (!bot) return;
        const reply = buildEchoReply(inbound, options.appId, now);
        void Promise.resolve(bot.send(reply)).catch((error: unknown) => logger(String(error)));
      });
    },
  };
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function withDeadline<T>(promise: Promise<T>, deadline: number, timeoutMs: number, label: string): Promise<T> {
  const remaining = Math.max(0, deadline - Date.now());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`roost echo: ${label} timed out after ${timeoutMs}ms`)), remaining);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}
function resolveTimeout(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_ECHO_READY_TIMEOUT_MS;
}

/**
 * Fetch the sendable bot service from the adapter. Same contract as the echo
 * module itself: a bot under `adapter.<platform>` exposing `send`
 * (AdapterBot.send). Without it there is nothing to send replies with, so
 * "listening" would be a false readiness report.
 */
function requireSendableBot(ctx: { get<T>(name: string): T | undefined }): EchoBot {
  const bot = ctx.get<EchoBot>(ADAPTER_SERVICE);
  if (!bot || typeof bot.send !== "function") {
    throw new Error(`roost echo: adapter did not provide a sendable bot service (${ADAPTER_SERVICE})`);
  }
  return bot;
}

export async function startEcho(options: EchoOptions): Promise<{ dispose: () => Promise<void> }> {
  const ctx = createContext();
  const logger = options.logger ?? ((line: string) => console.log(line));
  const timeoutMs = resolveTimeout(options.readyTimeoutMs);
  const deadline = Date.now() + timeoutMs;
  try {
    const echoFiber = ctx.plugin(createEchoModule({ appId: options.appId, logger }));
    const adapterFiber = ctx.plugin(options.module ?? qqOfficialModule, { appId: options.appId, clientSecret: options.clientSecret });
    await withDeadline(Promise.all([echoFiber.ready, adapterFiber.ready]), deadline, timeoutMs, "adapter startup");
    const bot = requireSendableBot(ctx);
    if (bot.ready) await withDeadline(Promise.resolve(bot.ready), deadline, timeoutMs, "gateway READY");
  } catch (error) {
    await ctx.dispose().catch(() => {});
    const message = errorText(error);
    throw new Error(message.startsWith("roost echo:") ? message : `roost echo: startup failed: ${message}`);
  }
  logger(`roost echo: listening as ${options.appId}`);
  return { dispose: async () => { await ctx.dispose(); } };
}
