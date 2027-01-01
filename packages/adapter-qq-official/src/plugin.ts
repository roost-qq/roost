// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module definition for the official QQ bot adapter.
 * Task 044: also installs the `attachments.resolve@1` service (secure
 * in-memory attachment download + files.store@1 registration); cleanup
 * rolls back in reverse and disposes the resolver.
 */
import {
  CONTRACTS,
  type AdapterBot,
  type AdapterRuntime,
  type FilesStoreService,
  type HostApi,
  type Message,
  type ModuleDefinition,
} from "@roost/sdk";
import { createAttachmentResolver, resolveAttachmentOptions } from "@roost/qq-media";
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

function createResolver(ctx: AdapterPluginContext, runtime: AdapterRuntime, config?: QQOfficialOptions) {
  const host = ctx.get<HostApi>(CONTRACTS.host);
  return createAttachmentResolver({
    options: resolveAttachmentOptions(config?.attachments ?? {}),
    fetchImpl: config?.fetchImpl ?? (host ? (host.fetch as unknown as typeof fetch) : undefined),
    filesStore: () => ctx.get<FilesStoreService>(CONTRACTS.filesStore),
    log: (...args) => runtime.log("[attachments]", ...args),
  });
}

function connectBot(host: HostApi | undefined, config: QQOfficialOptions, runtime: AdapterRuntime): Promise<AdapterBot> {
  return createQQOfficialSpec().connect(host ? { ...config, host } : config, runtime);
}

export const qqOfficialModule: ModuleDefinition<QQOfficialOptions> = {
  name: "adapter-qq-official",
  async apply(rawCtx, config) {
    const ctx = rawCtx as AdapterPluginContext;
    const runtime = createRuntime(ctx);
    const host = ctx.get<HostApi>(CONTRACTS.host);
    const resolver = createResolver(ctx, runtime, config);
    let disposed = false;
    let bot: AdapterBot | undefined;
    const cleanup = async (): Promise<void> => {
      disposed = true;
      resolver.dispose();
      const current = bot;
      bot = undefined;
      if (current) await current.close();
    };
    ctx.effect(() => () => cleanup()); // registered before connect to observe early unload
    let removeResolver: unknown;
    let connected: AdapterBot;
    try {
      removeResolver = ctx.provide(CONTRACTS.attachmentResolve, resolver);
      connected = await connectBot(host, config, runtime);
    } catch (error) {
      if (typeof removeResolver === "function") removeResolver();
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
