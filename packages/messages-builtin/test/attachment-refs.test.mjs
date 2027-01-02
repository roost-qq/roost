// SPDX-License-Identifier: MPL-2.0
// Task 062: resolved FileRef stamping and release-on-delete for the message
// archive (#57-07). All offline, temp dirs only.
import test from "node:test";
import assert from "node:assert/strict";
import { createNodeHostRuntime } from "@roost/host-node";
import { CONTRACTS } from "@roost/sdk";
import {
  ATTACHMENT_RESOLVED_EVENT,
  createMessagesService,
  ensureMessagesSchema,
  resolveMessagesSettings,
  setupMessagesFts,
} from "../src/index.ts";
import { FILEREF, FILEREF2, appendInput, inboundMessage, startMessages, waitFor, withTempDir } from "./helpers.mjs";

const USAGE = { refKind: "message", refId: "10:local:9:local-bot:3:m-1:0" };

function fakeStore() {
  const calls = [];
  return {
    calls,
    failOnce: false,
    async release(options) {
      if (this.failOnce) {
        this.failOnce = false;
        throw new Error("store offline");
      }
      calls.push(options);
    },
    async put() { return { ref: FILEREF, deduped: false }; },
    async retain() {},
    async dispose() {},
  };
}

function openDirect(dir, store, settingsOverrides = {}, extraOptions = {}) {
  const runtime = createNodeHostRuntime({ dataDir: dir });
  const host = runtime.host;
  const db = host.sql.open("messages.db");
  const settings = resolveMessagesSettings(settingsOverrides);
  ensureMessagesSchema(db);
  const ftsAvailable = setupMessagesFts(db);
  const service = createMessagesService(host, db, settings, { ftsAvailable, filesStore: () => store, ...extraOptions });
  return { service, cleanup: async () => { await service.dispose().catch(() => undefined); runtime.closeAll(); } };
}

function stampedInput(overrides = {}) {
  return appendInput({
    externalId: "m-1",
    attachments: [{ kind: "image", filename: "cat.png" }],
    ...overrides,
  });
}

function rowsOf(dir) {
  const runtime = createNodeHostRuntime({ dataDir: dir });
  const db = runtime.host.sql.open("messages.db");
  const rows = db.all("SELECT message_id, file_ref, kind, meta FROM message_attachments ORDER BY id ASC");
  db.close();
  return rows;
}

test("attachResolvedAttachment stamps the resolved ref onto the archived attachment", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const { service, cleanup } = openDirect(dir, store);
    try {
      const { entry } = await service.append(stampedInput());
      const stamped = await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, kind: "image", usage: USAGE });
      assert.equal(stamped, true);
      const rows = rowsOf(dir);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].file_ref, FILEREF);
      const meta = JSON.parse(rows[0].meta);
      assert.deepEqual(meta.usage, USAGE);
    } finally {
      await cleanup();
    }
  });
});

test("attachResolvedAttachment is idempotent, mismatch-aware and fail-closed on bad payloads", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const { service, cleanup } = openDirect(dir, store);
    try {
      await service.append(stampedInput());
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, usage: USAGE }), true);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, usage: USAGE }), true);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF2, usage: USAGE }), false);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 3, ref: FILEREF2 }), false);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "missing", attachmentIndex: 0, ref: FILEREF2 }), false);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: -1, ref: FILEREF2 }), false);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: "not-a-ref" }), false);
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF2, usage: { refKind: "BAD KIND", refId: USAGE.refId } }), false);
      assert.equal(await service.attachResolvedAttachment(null), false);
      const rows = rowsOf(dir);
      assert.equal(rows[0].file_ref, FILEREF);
    } finally {
      await cleanup();
    }
  });
});

test("deleteMessage releases the stamped usage with stored coordinates", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const { service, cleanup } = openDirect(dir, store);
    try {
      const { entry } = await service.append(stampedInput());
      await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, usage: USAGE });
      assert.equal(await service.deleteMessage(entry.id), true);
      await waitFor(() => store.calls.length > 0, "release call");
      assert.deepEqual(store.calls, [{ ref: FILEREF, refKind: "message", refId: USAGE.refId }]);
    } finally {
      await cleanup();
    }
  });
});

test("deleteScope releases only that scope's usages", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const { service, cleanup } = openDirect(dir, store);
    try {
      const { entry: a } = await service.append(stampedInput({ scopeId: "scope-a", externalId: "m-a", attachments: [{ kind: "image" }] }));
      const { entry: b } = await service.append(stampedInput({ scopeId: "scope-b", externalId: "m-b", attachments: [{ kind: "image" }] }));
      await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-a", attachmentIndex: 0, ref: FILEREF, usage: { refKind: "message", refId: "ref-a" } });
      await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-b", attachmentIndex: 0, ref: FILEREF2, usage: { refKind: "message", refId: "ref-b" } });
      await service.deleteScope("scope-a");
      await waitFor(() => store.calls.length > 0, "release call");
      assert.deepEqual(store.calls, [{ ref: FILEREF, refKind: "message", refId: "ref-a" }]);
      // scope-b rows survive untouched.
      const list = await service.list({ scopeId: "scope-b" });
      assert.equal(list.length, 1);
      assert.equal(list[0].id, b.id);
      assert.equal(a.id !== b.id, true);
    } finally {
      await cleanup();
    }
  });
});

test("entry-quota trim releases stamped usages", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const { service, cleanup } = openDirect(dir, store, { retentionDays: 0, maxEntries: 2 });
    try {
      const { entry: a } = await service.append(stampedInput({ externalId: "m-a", attachments: [{ kind: "image" }] }));
      await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-a", attachmentIndex: 0, ref: FILEREF, usage: { refKind: "message", refId: "ref-a" } });
      await service.append(stampedInput({ externalId: "m-b", attachments: [{ kind: "image" }] }));
      // Appending a third message trims the oldest row (a) inside the append
      // transaction; its already-stamped usage is released best-effort.
      await service.append(stampedInput({ externalId: "m-c", attachments: [{ kind: "image" }] }));
      await waitFor(() => store.calls.length > 0, "release call");
      assert.deepEqual(store.calls, [{ ref: FILEREF, refKind: "message", refId: "ref-a" }]);
      const list = await service.list({ scopeId: "scope-a" });
      assert.equal(list.length, 2);
      assert.ok(list.every((row) => row.id !== a.id));
    } finally {
      await cleanup();
    }
  });
});

test("release failures never block deletion; legacy rows release via external id", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const { service, cleanup } = openDirect(dir, store);
    try {
      const { entry } = await service.append(stampedInput());
      await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, usage: USAGE });
      // Legacy row: stamped ref without usage coordinates (no usage meta).
      await service.append(stampedInput({ externalId: "m-legacy", content: "legacy" }));
      await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-legacy", attachmentIndex: 0, ref: FILEREF2 });
      store.failOnce = true;
      assert.equal(await service.deleteMessage(entry.id), true);
      const remaining = await service.list({ scopeId: "scope-a" });
      assert.equal(remaining.length, 1);
      assert.equal(await service.deleteMessage(remaining[0].id), true);
      await waitFor(() => store.calls.length > 0, "legacy release call");
      assert.deepEqual(store.calls, [{ ref: FILEREF2, refKind: "message", refId: "m-legacy" }]);
    } finally {
      await cleanup();
    }
  });
});

test("stamping claims the usage so turn-end release skips archive-owned refs", async () => {
  await withTempDir(async (dir) => {
    const store = fakeStore();
    const claimed = [];
    const { service, cleanup } = openDirect(dir, store, {}, { onUsageStamped: (key) => claimed.push(key) });
    try {
      await service.append(stampedInput());
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, usage: USAGE }), true);
      assert.deepEqual(claimed, [USAGE.refId]);
      // Idempotent re-stamp of the same ref keeps the claim unchanged.
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0, ref: FILEREF, usage: USAGE }), true);
      assert.deepEqual(claimed, [USAGE.refId, USAGE.refId]);
      // Unstamped (missing message / invalid payload) and usage-less stamps never claim.
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "missing", attachmentIndex: 0, ref: FILEREF2, usage: USAGE }), false);
      await service.append(stampedInput({ externalId: "m-nousage" }));
      assert.equal(await service.attachResolvedAttachment({ platform: "local", botId: "local-bot", messageId: "m-nousage", attachmentIndex: 0, ref: FILEREF2 }), true);
      assert.equal(claimed.length, 2);
    } finally {
      await cleanup();
    }
  });
});

test("module wiring: attachment.resolved events stamp archive rows and claim the usage", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    const claims = [];
    ctx.provide(CONTRACTS.attachmentResolve, { async resolve() { return undefined; }, claimUsage: (key) => { claims.push(key); return true; } });
    try {
      ctx.emit("message.received", inboundMessage({
        attachments: [{ kind: "image", contentType: "image/png", filename: "cat.png", size: 10 }],
      }));
      await waitFor(async () => (await service.list({ allScopes: true })).length > 0, "archive append");
      ctx.emit(ATTACHMENT_RESOLVED_EVENT, {
        platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0,
        ref: FILEREF, kind: "image", usage: USAGE,
      });
      await waitFor(() => {
        const rows = rowsOf(dir);
        return rows.length > 0 && rows[0].file_ref === FILEREF;
      }, "stamp");
      await waitFor(() => claims.length === 1, "claim");
      const rows = rowsOf(dir);
      assert.deepEqual(JSON.parse(rows[0].meta).usage, USAGE);
      assert.deepEqual(claims, [USAGE.refId]);
    } finally {
      await ctx.dispose();
    }
  });
});
