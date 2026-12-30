// SPDX-License-Identifier: MPL-2.0
/**
 * Fake QQ official platform for in-memory scenario tests.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import type { AdapterBot, AdapterCapabilities, AdapterSpec, Message } from "@roost/sdk";
import { makeC2C, makeGroupAt, type C2CInput, type GroupAtInput } from "./fixtures.js";

const SEND_ERROR_CODE = "ROOST-E-SANDBOX-001";
const CLOSED_ERROR_CODE = "ROOST-E-SANDBOX-002";

export interface SandboxConfig {
  appId?: string;
  platform?: string;
}

export interface SandboxAdapterOptions {
  appId?: string;
  platform?: string;
  sendError?: Error | (() => Error | undefined);
  now?: () => number;
}

export interface SandboxBot extends AdapterBot {
  readonly closed: boolean;
}

export interface SandboxAdapter {
  spec: AdapterSpec<SandboxConfig>;
  module: ModuleDefinition<SandboxConfig>;
  install(target: { ctx: Context } | Context): void;
  inbound: {
    c2c(input: C2CInput): Message;
    groupAt(input: GroupAtInput): Message;
  };
  bot: SandboxBot;
  sent: Message[];
  capabilities: AdapterCapabilities;
}

function createError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function withErrorCode(error: Error): Error & { code: string } {
  const candidate = error as Error & { code?: unknown };
  if (typeof candidate.code === "string" && candidate.code.length > 0) {
    return candidate as Error & { code: string };
  }
  try {
    candidate.code = SEND_ERROR_CODE;
    return candidate as Error & { code: string };
  } catch {
    return createError(SEND_ERROR_CODE, error.message);
  }
}

export function createSandboxAdapter(options: SandboxAdapterOptions = {}): SandboxAdapter {
  const appId = options.appId ?? "test-app";
  const platform = options.platform ?? "qq-official";
  const now = options.now ?? (() => Date.now());
  const sent: Message[] = [];
  let closed = false;
  let sendCount = 0;
  let activeCtx: Context | undefined;

  const capabilities: AdapterCapabilities = {
    markdown: false,
    buttons: false,
    recall: true,
    edit: false,
    mediaUpload: false,
    maxTextLen: 2000,
    rateLimit: 5,
  };

  function resolveSendError(): Error | undefined {
    return typeof options.sendError === "function" ? options.sendError() : options.sendError;
  }

  const bot: SandboxBot = {
    id: appId,
    get closed() {
      return closed;
    },
    async send(message: Message): Promise<{ id: string }> {
      if (closed) throw createError(CLOSED_ERROR_CODE, "adapter-sandbox: bot is closed");
      const failure = resolveSendError();
      if (failure) throw withErrorCode(failure);
      sent.push(message);
      sendCount += 1;
      if (activeCtx) activeCtx.emit("message.sent", message);
      return { id: `sandbox-${sendCount}` };
    },
    async close(): Promise<void> {
      closed = true;
      activeCtx = undefined;
    },
  };

  const spec: AdapterSpec<SandboxConfig> = {
    platform,
    name: "adapter-sandbox",
    events: ["message.received", "message.sent"],
    async connect(): Promise<AdapterBot> {
      return bot;
    },
  };

  function install(target: { ctx: Context } | Context): void {
    const ctx = "ctx" in target ? target.ctx : target;
    activeCtx = ctx;
    ctx.provide("adapter.qq-official@1", bot);
    ctx.provide("adapter.qq-official.capabilities@1", capabilities);
    ctx.effect(() => () => {
      if (activeCtx === ctx) activeCtx = undefined;
    });
  }

  const module: ModuleDefinition<SandboxConfig> = {
    name: "adapter-sandbox",
    apply(ctx: Context): () => Promise<void> {
      install(ctx);
      return () => bot.close();
    },
  };

  const inbound = {
    c2c(input: C2CInput): Message {
      return makeC2C({
        ...input,
        appId: input.appId ?? appId,
        platform: input.platform ?? platform,
        timestamp: input.timestamp ?? now(),
      });
    },
    groupAt(input: GroupAtInput): Message {
      return makeGroupAt({
        ...input,
        appId: input.appId ?? appId,
        platform: input.platform ?? platform,
        timestamp: input.timestamp ?? now(),
      });
    },
  };

  return { spec, module, install, inbound, bot, sent, capabilities };
}
