// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module definition for the official QQ bot adapter.
 */
import type { AdapterRuntime, Message, ModuleDefinition } from "@roost/sdk";
import { QQ_OFFICIAL_CAPABILITIES } from "./outbound.js";
import { createQQOfficialSpec, type QQOfficialOptions } from "./spec.js";

export const SERVICE_NAME = "adapter.qq-official@1";
export const CAPABILITIES_SERVICE_NAME = "adapter.qq-official.capabilities@1";
export const MESSAGE_RECEIVED_EVENT = "message.received";

interface AdapterPluginContext {
  provide<T>(name: string, value: T): unknown;
  emit(event: string, ...args: unknown[]): void;
}

function createRuntime(ctx: AdapterPluginContext): AdapterRuntime {
  return {
    log: (...args) => console.log("[adapter-qq-official]", ...args),
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    emitMessage: (message: Message) => ctx.emit(MESSAGE_RECEIVED_EVENT, message),
  };
}

export const qqOfficialModule: ModuleDefinition<QQOfficialOptions> = {
  name: "adapter-qq-official",
  async apply(rawCtx, config) {
    const ctx = rawCtx as AdapterPluginContext;
    const runtime = createRuntime(ctx);
    const bot = await createQQOfficialSpec().connect(config, runtime);
    ctx.provide(SERVICE_NAME, bot);
    ctx.provide(CAPABILITIES_SERVICE_NAME, QQ_OFFICIAL_CAPABILITIES);
    return () => bot.close();
  },
};
