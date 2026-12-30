// SPDX-License-Identifier: MPL-2.0
import { createContext, type ModuleDefinition } from "@roost/kernel";
import { qqOfficialModule, type QQOfficialOptions } from "@roost/adapter-qq-official";

const ADAPTER_SERVICE = "adapter.qq-official@1";
const ECHO_PLATFORM = "qq-official";

/** Structural mirror of `@roost/sdk` Message so the CLI needs no extra workspace dependency. */
export interface Message {
  id: string;
  platform: string;
  botId: string;
  channel: { id: string; type: "group" | "private" | "channel" };
  sender: { id: string; role?: "owner" | "admin" | "member" };
  segments: Array<{ type: string; text?: unknown }>;
  timestamp: number;
}

interface EchoBot {
  send(message: Message): Promise<{ id: string }>;
}

export interface EchoOptions {
  appId: string;
  clientSecret: string;
  module?: ModuleDefinition<QQOfficialOptions>;
  logger?: (line: string) => void;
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
    }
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

export async function startEcho(options: EchoOptions): Promise<{ dispose: () => Promise<void> }> {
  const ctx = createContext();
  const logger = options.logger ?? ((line: string) => console.log(line));
  ctx.plugin(createEchoModule({ appId: options.appId, logger }));
  ctx.plugin(options.module ?? qqOfficialModule, { appId: options.appId, clientSecret: options.clientSecret });
  logger(`roost echo: listening as ${options.appId}`);
  return {
    dispose: async () => {
      await ctx.dispose();
    },
  };
}
