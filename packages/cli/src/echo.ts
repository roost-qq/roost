// SPDX-License-Identifier: MPL-2.0
import { createContext, type ModuleDefinition } from "@roost/kernel";
import { qqOfficialModule, type QQOfficialOptions } from "@roost/adapter-qq-official";

const ADAPTER_SERVICE = "adapter.qq-official@1";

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

export function buildEchoReply(message: Message, appId: string): Message {
  const parts: string[] = [];
  for (const segment of message.segments) {
    if (segment.type === "text" || segment.type === "markdown") {
      if (typeof segment.text === "string") parts.push(segment.text);
    }
  }
  return {
    id: globalThis.crypto.randomUUID(),
    platform: "qq-official",
    botId: appId,
    channel: { ...message.channel },
    sender: { id: "bot", role: "owner" },
    segments: [{ type: "text", text: parts.join("") }],
    timestamp: Date.now(),
  };
}

export async function startEcho(options: EchoOptions): Promise<{ dispose: () => Promise<void> }> {
  const ctx = createContext();
  const logger = options.logger ?? ((line: string) => console.log(line));
  ctx.on("message.received", (message) => {
    const bot = ctx.get<EchoBot>(ADAPTER_SERVICE);
    if (!bot) return;
    const reply = buildEchoReply(message as Message, options.appId);
    void bot.send(reply).catch((error: unknown) => logger(String(error)));
  });
  ctx.plugin(options.module ?? qqOfficialModule, { appId: options.appId, clientSecret: options.clientSecret });
  logger(`roost echo: listening as ${options.appId}`);
  return {
    dispose: async () => {
      await ctx.dispose();
    },
  };
}
