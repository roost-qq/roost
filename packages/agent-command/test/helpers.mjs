// SPDX-License-Identifier: MPL-2.0
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { trimWindow } from "@roost/session-builtin";
import { AGENT_SERVICE, METRICS_SERVICE, agentCommandModule } from "../src/index.ts";

export function makeMessage(overrides = {}) {
  return {
    id: "m1",
    platform: "qq-official",
    botId: "app1",
    channel: { id: "c1", type: "private" },
    sender: { id: "u1" },
    segments: [{ type: "text", text: "hello" }],
    timestamp: 1,
    ...overrides,
  };
}

export function textMessage(text, overrides = {}) {
  const message = makeMessage(overrides);
  if (!overrides.segments) message.segments = [{ type: "text", text }];
  return message;
}

export function createFakeAdapter(options = {}) {
  const platform = options.platform ?? "qq-official";
  const sent = [];
  let count = 0;
  let failure = options.sendError;
  const bot = {
    id: options.id ?? "app1",
    async send(message) {
      const error = typeof failure === "function" ? failure(message, count) : failure;
      if (error) throw error;
      sent.push(message);
      count += 1;
      return { id: `out-${count}` };
    },
    async close() {},
  };
  return {
    platform,
    bot,
    sent,
    capabilities: options.capabilities ?? {
      markdown: false,
      buttons: false,
      recall: true,
      edit: false,
      mediaUpload: false,
      maxTextLen: 2000,
      rateLimit: 5,
    },
    setError(value) {
      failure = value;
    },
  };
}

export function createFakeAi(handler) {
  const calls = [];
  const normalize = (result) => {
    if (result instanceof Error) throw result;
    if (typeof result === "string") return { content: result, finishReason: "stop", model: "fake-model" };
    return {
      content: result?.content ?? "",
      finishReason: result?.finishReason ?? "stop",
      model: result?.model ?? "fake-model",
    };
  };
  const ai = {
    async chat(request) {
      calls.push({ type: "chat", request });
      return normalize(await handler(request, calls.length));
    },
    async chatStream(request, onDelta) {
      calls.push({ type: "stream", request });
      const response = normalize(await handler(request, calls.length));
      const half = Math.ceil(response.content.length / 2);
      if (half > 0) onDelta(response.content.slice(0, half));
      if (response.content.length > half) onDelta(response.content.slice(half));
      return response;
    },
  };
  return { ai, calls };
}

export function createMemorySession() {
  const scopes = new Map();
  let counter = 0;
  const failures = { append: 0, history: 0, reset: 0, stats: 0 };
  const service = {
    failures,
    async append(scopeId, input) {
      if (failures.append > 0) {
        failures.append -= 1;
        throw new Error("memory-session: append failed");
      }
      const inputs = Array.isArray(input) ? input : [input];
      const list = scopes.get(scopeId) ?? [];
      const created = [];
      for (const item of inputs) {
        counter += 1;
        const entry = {
          id: `s-${counter}`,
          scopeId,
          seq: list.length + 1,
          role: item.role,
          content: item.content,
          at: item.at ?? counter,
        };
        if (item.segments !== undefined) entry.segments = item.segments;
        if (item.origin !== undefined) entry.origin = item.origin;
        if (item.meta !== undefined) entry.meta = item.meta;
        list.push(entry);
        created.push(entry);
      }
      scopes.set(scopeId, list);
      return created;
    },
    async history(scopeId, options = {}) {
      if (failures.history > 0) {
        failures.history -= 1;
        throw new Error("memory-session: history failed");
      }
      const list = scopes.get(scopeId) ?? [];
      const limited = options.limit ? list.slice(-options.limit) : [...list];
      return trimWindow(limited, {
        maxMessages: options.maxMessages,
        maxChars: options.maxChars,
        includeSystem: options.includeSystem,
      });
    },
    async reset(scopeId) {
      if (failures.reset > 0) {
        failures.reset -= 1;
        throw new Error("memory-session: reset failed");
      }
      scopes.delete(scopeId);
    },
    async scopes() {
      return [...scopes.keys()];
    },
    async stats(scopeId) {
      if (failures.stats > 0) {
        failures.stats -= 1;
        throw new Error("memory-session: stats failed");
      }
      const list = scopes.get(scopeId) ?? [];
      return {
        scopeId,
        count: list.length,
        firstAt: list.length ? list[0].at : null,
        lastAt: list.length ? list[list.length - 1].at : null,
        resetCount: 0,
      };
    },
    async close() {},
  };
  return { service, scopes };
}

export function createFakeKv() {
  const store = new Map();
  return {
    store,
    async get(namespace, key) {
      return store.get(`${namespace}\u001f${key}`);
    },
    async set(namespace, key, value) {
      store.set(`${namespace}\u001f${key}`, value);
    },
    async delete(namespace, key) {
      return store.delete(`${namespace}\u001f${key}`);
    },
    async list(namespace, prefix = "") {
      const out = [];
      for (const [full, value] of store) {
        const [ns, key] = full.split("\u001f");
        if (ns === namespace && key.startsWith(prefix)) out.push({ key, value });
      }
      return out;
    },
    async clear() {
      store.clear();
    },
    async close() {},
  };
}

export function createAgentEnv(options = {}) {
  const ctx = createContext();
  const platform = options.platform ?? "qq-official";
  const adapter = options.adapter ?? createFakeAdapter({ platform });
  const capabilities = options.capabilities === undefined ? adapter.capabilities : options.capabilities;
  if (options.installAdapter !== false) {
    ctx.provide(`adapter.${platform}@1`, adapter.bot);
    if (capabilities !== false) ctx.provide(`adapter.${platform}.capabilities@1`, capabilities);
  }
  const aiHolder = options.ai ?? createFakeAi(options.aiHandler ?? (() => "reply"));
  const sessionHolder = options.session ?? createMemorySession();
  ctx.provide(CONTRACTS.aiChat, aiHolder.ai ?? aiHolder);
  ctx.provide(CONTRACTS.session, sessionHolder.service ?? sessionHolder);
  if (options.kv) ctx.provide(CONTRACTS.storageKv, options.kv);
  const logs = [];
  const config = { ...(options.config ?? {}) };
  if (!("logger" in config)) config.logger = (line) => logs.push(line);
  const fiber = ctx.plugin(agentCommandModule, config);
  const agent = ctx.get(AGENT_SERVICE);
  const metrics = ctx.get(METRICS_SERVICE);
  return {
    ctx,
    fiber,
    adapter,
    ai: aiHolder,
    session: sessionHolder,
    logs,
    agent,
    metrics,
    emit(message) {
      ctx.emit("message.received", message);
    },
    async settle() {
      await agent.whenIdle();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

export async function waitUntil(predicate, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("waitUntil: condition not met");
}
