// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACTS } from "@roost/sdk";
import { createNodeHostRuntime } from "@roost/host-node";
import { MESSAGES_SERVICE } from "@roost/messages-builtin";
import { RuntimeError, createRoostRuntime, loadRuntimeConfig } from "../src/index.ts";

const API_KEY = "sk-live-fake-key-messages-123456";

function withTempDirs(fn) {
  const base = mkdtempSync(join(tmpdir(), "roost-runtime-messages-"));
  const cleanup = () => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  const handle = fn(base);
  if (handle && typeof handle.then === "function") return handle.finally(cleanup);
  cleanup();
  return handle;
}

function baseEnv(dataDir, extra = {}) {
  return {
    ROOST_AI_BASE_URL: "https://ai.example.test/v1",
    ROOST_AI_API_KEY: API_KEY,
    ROOST_AI_MODEL: "mock-model",
    ROOST_AI_MAX_RETRIES: "0",
    ROOST_AI_TIMEOUT_MS: "2000",
    ROOST_DATA_DIR: dataDir,
    ...extra,
  };
}

function openAiPayload(content) {
  return {
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    model: "mock-model",
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  };
}

function makeFetchMock(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    const call = { url: String(url), body };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fn, calls };
}

async function waitFor(predicate, label = "condition", timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("runtime config resolves messages defaults, env overrides and summary redaction", () => {
  const defaults = loadRuntimeConfig({ env: baseEnv("/tmp/data"), mode: "local" });
  assert.deepEqual(defaults.messages, { archive: "auto", retentionDays: 90, maxEntries: 100_000 });
  assert.equal(defaults.summary.messagesArchive, "auto");
  assert.equal(defaults.summary.messagesRetentionDays, 90);
  assert.equal(defaults.summary.messagesMaxEntries, 100_000);
  assert.ok(defaults.summary.modules.includes("messages-builtin"));
  const serialized = JSON.stringify(defaults.summary);
  assert.ok(!serialized.includes(API_KEY));
  assert.ok(!serialized.includes("apiKey"));

  const custom = loadRuntimeConfig({
    env: baseEnv("/tmp/data", {
      ROOST_MESSAGES_ARCHIVE: " OFF ",
      ROOST_MESSAGES_RETENTION_DAYS: "0",
      ROOST_MESSAGES_MAX_ENTRIES: "500",
    }),
    mode: "local",
  });
  assert.deepEqual(custom.messages, { archive: "off", retentionDays: 0, maxEntries: 500 });
  assert.equal(custom.summary.messagesArchive, "off");
  assert.equal(custom.summary.messagesRetentionDays, 0);
  assert.equal(custom.summary.messagesMaxEntries, 500);
  assert.equal(custom.summary.modules.includes("messages-builtin"), false);

  const overridden = loadRuntimeConfig({
    env: baseEnv("/tmp/data", { ROOST_MESSAGES_RETENTION_DAYS: "10" }),
    mode: "local",
    overrides: { messagesArchive: "off", messagesRetentionDays: 30, messagesMaxEntries: 42 },
  });
  assert.deepEqual(overridden.messages, { archive: "off", retentionDays: 30, maxEntries: 42 });
});

test("runtime config rejects invalid messages variables with 002 without echoing values", () => {
  const cases = [
    ["ROOST_MESSAGES_ARCHIVE", "on"],
    ["ROOST_MESSAGES_ARCHIVE", ""],
    ["ROOST_MESSAGES_RETENTION_DAYS", "-1"],
    ["ROOST_MESSAGES_RETENTION_DAYS", "1.5"],
    ["ROOST_MESSAGES_RETENTION_DAYS", "abc"],
    ["ROOST_MESSAGES_RETENTION_DAYS", "36501"],
    ["ROOST_MESSAGES_RETENTION_DAYS", ""],
    ["ROOST_MESSAGES_MAX_ENTRIES", "-1"],
    ["ROOST_MESSAGES_MAX_ENTRIES", "abc"],
    ["ROOST_MESSAGES_MAX_ENTRIES", "10000001"],
    ["ROOST_MESSAGES_MAX_ENTRIES", "1.5"],
  ];
  for (const [key, value] of cases) {
    assert.throws(
      () => loadRuntimeConfig({ env: baseEnv("/tmp/data", { [key]: value }), mode: "local" }),
      (error) => {
        assert.ok(error instanceof RuntimeError);
        assert.equal(error.code, "ROOST-E-RUNTIME-002");
        assert.ok(error.message.includes(key));
        if (value.length > 0) assert.equal(error.message.includes(value), false, `echoed ${value}`);
        return true;
      },
    );
  }
  assert.throws(
    () => loadRuntimeConfig({ env: baseEnv("/tmp/data", { ROOST_MESSAGES_UNKNOWN: "1" }), mode: "local" }),
    (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_MESSAGES_UNKNOWN"),
  );
});

test("runtime auto mounts messages@1, archives inbound and outbound local turns and flushes on dispose", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "auto");
    const logs = [];
    const mock = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("answer-1")), { status: 200 }));
    const rt = await createRoostRuntime({
      env: baseEnv(dataDir),
      fetchImpl: mock.fn,
      logger: (line) => logs.push(line),
    });
    try {
      assert.equal(rt.summary.messagesArchive, "auto");
      assert.ok(rt.status().fibers.includes("messages-builtin"));
      const messages = rt.ctx.get(MESSAGES_SERVICE);
      assert.ok(messages);
      const replies = [];
      rt.local.replies((message) => replies.push(message));
      rt.local.send({ text: "hello archive" });
      await rt.whenIdle();
      assert.equal(replies.length, 1);
      const session = rt.ctx.get(CONTRACTS.session);
      const scopes = await session.scopes();
      assert.equal(scopes.length, 1);
      const entries = await waitFor(async () => {
        const list = await messages.list({ scopeId: scopes[0] });
        return list.length >= 2 ? list : undefined;
      }, "inbound and outbound archive");
      assert.equal(entries.length, 2);
      const outbound = entries.find((entry) => entry.direction === "out");
      const inbound = entries.find((entry) => entry.direction === "in");
      assert.ok(inbound && outbound);
      assert.equal(inbound.content, "hello archive");
      assert.equal(inbound.senderId, "local-user");
      assert.equal(inbound.platform, "local");
      assert.equal(inbound.botId, "local-bot");
      assert.equal(typeof inbound.externalId, "string");
      assert.equal(outbound.content, "answer-1");
      assert.equal(outbound.senderId, "local-bot");
      assert.equal(outbound.scopeId, scopes[0]);
      assert.equal(outbound.platform, "local");
      assert.equal(typeof outbound.externalId, "string");
      assert.equal((await messages.search({ scopeId: scopes[0], query: "archive" })).length, 1);
      assert.equal((await messages.search({ scopeId: scopes[0], query: "answer" })).length, 1);
      const joinedLogs = logs.join("\n");
      assert.ok(!joinedLogs.includes("hello archive"));
      assert.ok(!joinedLogs.includes("answer-1"));
      assert.ok(!joinedLogs.includes(API_KEY));
    } finally {
      await rt.dispose();
    }
    const check = createNodeHostRuntime({ dataDir });
    try {
      const db = check.host.sql.open("roost.db");
      try {
        assert.equal(db.get("SELECT COUNT(*) AS count FROM messages").count, 2);
      } finally {
        db.close();
      }
    } finally {
      check.closeAll();
    }
  });
});

test("runtime off does not mount messages@1 or create archive tables, while chat still works", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "off");
    const mock = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("still-answers")), { status: 200 }));
    const rt = await createRoostRuntime({
      env: baseEnv(dataDir, { ROOST_MESSAGES_ARCHIVE: "off" }),
      fetchImpl: mock.fn,
    });
    try {
      assert.equal(rt.ctx.get(MESSAGES_SERVICE), undefined);
      assert.equal(rt.summary.modules.includes("messages-builtin"), false);
      assert.equal(rt.status().fibers.includes("messages-builtin"), false);
      const replies = [];
      rt.local.replies((message) => replies.push(message));
      rt.local.send({ text: "hello" });
      await rt.whenIdle();
      assert.equal(replies.length, 1);
      const db = rt.hostRuntime.host.sql.open("roost.db");
      try {
        const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
        assert.equal(tables.includes("messages"), false);
        assert.equal(tables.includes("message_attachments"), false);
        assert.equal(tables.includes("messages_fts"), false);
      } finally {
        db.close();
      }
    } finally {
      await rt.dispose();
    }
  });
});

test("runtime archives inbound attachments as FileRef metadata without signed URLs", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "attachments");
    const fileRef = `fil_${"d".repeat(32)}`;
    const mock = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("saw image")), { status: 200 }));
    const rt = await createRoostRuntime({ env: baseEnv(dataDir), fetchImpl: mock.fn });
    try {
      rt.ctx.emit("message.received", {
        id: "att-1",
        platform: "local",
        botId: "local-bot",
        channel: { id: "local", type: "private" },
        sender: { id: "local-user" },
        segments: [{ type: "text", text: "[图片: cat.png]" }],
        timestamp: Date.now(),
        attachments: [
          {
            kind: "image",
            contentType: "image/png",
            filename: "cat.png",
            size: 12,
            width: 2,
            height: 2,
            url: "https://signed.example/x?token=secret",
            fileRef,
          },
        ],
      });
      await rt.whenIdle();
      const messages = rt.ctx.get(MESSAGES_SERVICE);
      const inbound = await waitFor(async () => {
        const list = await messages.list({ allScopes: true, direction: "in" });
        return list.find((entry) => entry.externalId === "att-1");
      }, "attachment archive");
      assert.equal(inbound.content, "[图片: cat.png]");
      assert.equal(inbound.attachments.length, 1);
      assert.equal(inbound.attachments[0].fileRef, fileRef);
      assert.equal(inbound.attachments[0].filename, "cat.png");
      const serialized = JSON.stringify(inbound);
      assert.ok(!serialized.includes("signed.example"));
      assert.ok(!serialized.includes("token=secret"));
    } finally {
      await rt.dispose();
    }
  });
});

test("runtime does not archive an outbound reply when adapter send fails", async () => {
  await withTempDirs(async (base) => {
    const dataDir = join(base, "send-failure");
    const failingModule = {
      name: "adapter-local-failing",
      apply(ctx, config) {
        const bot = {
          id: config?.botId ?? "local-bot",
          async send() {
            throw new Error("send boom");
          },
          async close() {},
        };
        ctx.provide("adapter.local@1", bot);
        ctx.provide("adapter.local.capabilities@1", {
          markdown: false,
          buttons: false,
          recall: false,
          edit: false,
          mediaUpload: false,
          maxTextLen: 2000,
        });
        return () => {};
      },
    };
    const mock = makeFetchMock(() => new Response(JSON.stringify(openAiPayload("reply that fails")), { status: 200 }));
    const rt = await createRoostRuntime({
      env: baseEnv(dataDir),
      fetchImpl: mock.fn,
      adapterModules: { local: failingModule },
    });
    try {
      rt.ctx.emit("message.received", {
        id: "fail-1",
        platform: "local",
        botId: "local-bot",
        channel: { id: "local", type: "private" },
        sender: { id: "local-user" },
        segments: [{ type: "text", text: "trigger reply" }],
        timestamp: Date.now(),
      });
      await rt.whenIdle();
      const messages = rt.ctx.get(MESSAGES_SERVICE);
      const entries = await waitFor(async () => {
        const list = await messages.list({ allScopes: true });
        return list.length >= 1 ? list : undefined;
      }, "inbound archive");
      assert.equal(entries.filter((entry) => entry.direction === "out").length, 0);
      assert.equal(entries.filter((entry) => entry.direction === "in").length, 1);
      assert.equal(entries[0].content, "trigger reply");
    } finally {
      await rt.dispose();
    }
  });
});
