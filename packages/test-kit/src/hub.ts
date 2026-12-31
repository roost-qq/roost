// SPDX-License-Identifier: MPL-2.0
/**
 * Multi-platform / multi-account sandbox hub (R-008).
 *
 * Each account is an independent sandbox adapter with isolated send recording.
 * Installing a hub registers, per platform, the generic services
 * `adapter.<platform>@1` / `adapter.<platform>.capabilities@1` (first account
 * of that platform only, never overwritten), and per account the scoped
 * services `adapter.<platform>.<botId>@1` / `...capabilities@1`.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import type { AdapterCapabilities, Message } from "@roost/sdk";
import { makeC2C, makeGroupAt, type C2CInput, type GroupAtInput } from "./fixtures.js";
import { createSandboxAdapter, type SandboxAdapter } from "./sandbox.js";

export interface SandboxAccountSpec {
  platform: string;
  botId: string;
  capabilities?: Partial<AdapterCapabilities>;
  sendError?: Error | (() => Error | undefined);
}

export interface SandboxHubOptions {
  accounts: SandboxAccountSpec[];
  now?: () => number;
}

export interface HubC2CInput extends Omit<C2CInput, "appId" | "platform"> {
  platform: string;
  botId: string;
}

export interface HubGroupAtInput extends Omit<GroupAtInput, "appId" | "platform"> {
  platform: string;
  botId: string;
}

export interface SandboxHub {
  adapters: SandboxAdapter[];
  install(ctx: Context): void;
  module: ModuleDefinition;
  adapter(platform: string, botId: string): SandboxAdapter;
  sent(platform: string, botId: string): Message[];
  sendCount(platform: string, botId: string): number;
  inbound: {
    c2c(input: HubC2CInput): Message;
    groupAt(input: HubGroupAtInput): Message;
  };
}

export function createSandboxHub(options: SandboxHubOptions): SandboxHub {
  const now = options.now ?? (() => Date.now());
  const entries = options.accounts.map((spec) => ({
    spec,
    adapter: createSandboxAdapter({
      appId: spec.botId,
      platform: spec.platform,
      now,
      ...(spec.sendError !== undefined ? { sendError: spec.sendError } : {}),
      ...(spec.capabilities !== undefined ? { capabilities: spec.capabilities } : {}),
    }),
  }));
  const find = (platform: string, botId: string) => {
    const entry = entries.find((item) => item.spec.platform === platform && item.spec.botId === botId);
    if (!entry) throw new Error(`sandbox-hub: unknown account ${platform}/${botId}`);
    return entry;
  };
  const install = (ctx: Context): void => {
    const seen = new Set<string>();
    for (const { spec, adapter } of entries) {
      const generic = !seen.has(spec.platform);
      seen.add(spec.platform);
      adapter.install(ctx, { generic, account: true });
    }
  };
  const module: ModuleDefinition = {
    name: "adapter-sandbox-hub",
    apply(ctx) {
      install(ctx);
      return async () => {
        for (const { adapter } of entries) await adapter.bot.close();
      };
    },
  };
  const inboundBase = (input: HubC2CInput | HubGroupAtInput) => ({
    id: input.id,
    content: input.content,
    sender: input.sender,
    timestamp: input.timestamp ?? now(),
    appId: input.botId,
    platform: input.platform,
  });
  const inbound = {
    c2c(input: HubC2CInput): Message {
      return makeC2C({ ...inboundBase(input), channel: input.channel });
    },
    groupAt(input: HubGroupAtInput): Message {
      return makeGroupAt({ ...inboundBase(input), groupId: input.groupId });
    },
  };
  return {
    adapters: entries.map((entry) => entry.adapter),
    install,
    module,
    adapter: (platform, botId) => find(platform, botId).adapter,
    sent: (platform, botId) => find(platform, botId).adapter.sent,
    sendCount: (platform, botId) => find(platform, botId).adapter.sent.length,
    inbound,
  };
}
