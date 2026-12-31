// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module definition for the official QQ bot adapter.
 */
import { CONTRACTS, type AdapterBot, type AdapterRuntime, type HostApi, type Message, type ModuleDefinition } from "@roost/sdk";
import { QQ_OFFICIAL_CAPABILITIES } from "./outbound.js";
import { createQQOfficialSpec, type QQOfficialOptions } from "./spec.js";

export const SERVICE_NAME = "adapter.qq-official@1";
export const CAPABILITIES_SERVICE_NAME = "adapter.qq-official.capabilities@1";
export const MESSAGE_RECEIVED_EVENT = "message.received";

interface AdapterPluginContext {
  provide<T>(name: string, value: T): unknown;
  get<T = unknown>(name: string): T | undefined;
  emit(event: string, ...args: unknown[]): void;
  effect(setup: () => (() => void | Promise<void>) | void): unknown;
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
    const host = ctx.get<HostApi>(CONTRACTS.host);
    let disposed = false;
    let bot: AdapterBot | undefined;
    const cleanup = async (): Promise<void> => {
      disposed = true;
      const current = bot;
      bot = undefined;
      if (current) await current.close();
    };
    ctx.effect(() => () => cleanup()); // registered before connect to observe early unload
    let connected: AdapterBot;
    try {
      connected = await createQQOfficialSpec().connect(host ? { ...config, host } : config, runtime);
    } catch (error) {
      await cleanup();
      throw error;
    }
    if (disposed) {
      await connected.close();
      return;
    }
    try {
      bot = connected;
      ctx.provide(SERVICE_NAME, bot);
      ctx.provide(CAPABILITIES_SERVICE_NAME, QQ_OFFICIAL_CAPABILITIES);
    } catch (error) {
      await cleanup();
      throw error;
    }
    return () => cleanup();
  },
};
