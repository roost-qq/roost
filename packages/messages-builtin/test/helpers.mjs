// SPDX-License-Identifier: MPL-2.0
/** Shared fixtures for @roost/messages-builtin tests (temp dirs only). */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { hostNodeModule, createNodeHostRuntime } from "@roost/host-node";
import {
  MESSAGES_SERVICE,
  createMessagesService,
  ensureMessagesSchema,
  messagesBuiltinModule,
  resolveMessagesSettings,
  setupMessagesFts,
} from "../src/index.ts";

export const FILEREF = `fil_${"a".repeat(32)}`;
export const FILEREF2 = `fil_${"b".repeat(32)}`;

export function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-messages-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  const result = fn(dir);
  if (result && typeof result.then === "function") return result.finally(cleanup);
  cleanup();
  return result;
}

export function startMessages(dir, config = {}, options = {}) {
  const ctx = createContext();
  ctx.plugin(hostNodeModule, { dataDir: dir });
  const fiber = ctx.plugin(messagesBuiltinModule, { file: "messages.db", ...config });
  const service = ctx.get(MESSAGES_SERVICE);
  return { ctx, fiber, service, options };
}

export function openRaw(dir, file = "messages.db") {
  return createNodeHostRuntime({ dataDir: dir }).host.sql.open(file);
}

export function openServiceDirect(dir, options = {}, settings = {}) {
  const runtime = createNodeHostRuntime({ dataDir: dir });
  const db = runtime.host.sql.open(settings.file ?? "messages.db");
  const resolved = resolveMessagesSettings(settings);
  ensureMessagesSchema(db);
  const ftsAvailable = options.ftsAvailable === false ? false : setupMessagesFts(db);
  const service = createMessagesService(runtime.host, db, resolved, { ftsAvailable });
  return {
    runtime,
    db,
    host: runtime.host,
    service,
    cleanup: async () => {
      await service.dispose().catch(() => undefined);
      runtime.closeAll();
    },
  };
}

export function appendInput(overrides = {}) {
  return {
    platform: "local",
    botId: "local-bot",
    scopeId: "scope-a",
    channelType: "private",
    senderId: "local-user",
    direction: "in",
    content: "hello archive",
    ...overrides,
  };
}

export function inboundMessage(overrides = {}) {
  return {
    id: "m-1",
    platform: "local",
    botId: "local-bot",
    channel: { id: "chat-1", type: "private" },
    sender: { id: "local-user", role: "member" },
    segments: [{ type: "text", text: "hello archive" }],
    timestamp: Date.now(),
    ...overrides,
  };
}

export function outboundEvent(overrides = {}) {
  return {
    platform: "local",
    botId: "local-bot",
    scopeId: "scope-a",
    channelType: "private",
    senderId: "local-bot",
    senderRole: "owner",
    externalId: "out-1",
    content: "reply from bot",
    timestamp: Date.now() + 500,
    ...overrides,
  };
}

export async function waitFor(predicate, label = "condition", timeoutMs = 1500) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function expectRejects(promise, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Error);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}
