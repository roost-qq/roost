// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS, validateManifest } from "@roost/sdk";
import { createNodeHostRuntime, hostNodeModule } from "@roost/host-node";
import { storageSqliteModule } from "@roost/storage-sqlite";
import { sessionBuiltinModule } from "@roost/session-builtin";
import {
  MESSAGES_MODULE_NAME,
  MESSAGES_SCHEMA_VERSION,
  MESSAGES_SERVICE,
  SCHEMA_MIGRATIONS_TABLE,
  createMessagesService,
  ensureMessagesSchema,
  messagesBuiltinModule,
  resolveMessagesSettings,
  setupMessagesFts,
} from "../src/index.ts";
import {
  FILEREF,
  appendInput,
  expectRejects,
  inboundMessage,
  openRaw,
  openServiceDirect,
  startMessages,
  waitFor,
  withTempDir,
} from "./helpers.mjs";

test("config resolves defaults and rejects invalid values without echoing them", () => {
  const defaults = resolveMessagesSettings();
  assert.equal(defaults.file, "roost.db");
  assert.equal(defaults.retentionDays, 90);
  assert.equal(defaults.maxEntries, 100_000);
  assert.equal(defaults.maxBytes, 64 * 1024 * 1024);
  assert.equal(defaults.flushTimeoutMs, 1000);
  assert.equal(defaults.busyTimeoutMs, undefined);
  assert.equal(Object.isFrozen(defaults), true);
  const custom = resolveMessagesSettings({
    file: "nested/messages.db",
    busyTimeoutMs: 250,
    retentionDays: 0,
    maxEntries: 0,
    maxBytes: 0,
    flushTimeoutMs: 50,
    secrets: ["s"],
  });
  assert.equal(custom.file, "nested/messages.db");
  assert.equal(custom.busyTimeoutMs, 250);
  assert.equal(custom.retentionDays, 0);
  assert.equal(custom.maxEntries, 0);
  assert.equal(custom.maxBytes, 0);
  assert.equal(custom.flushTimeoutMs, 50);
  assert.deepEqual(custom.secrets, ["s"]);

  const bad = [
    { file: "../escape.db" },
    { file: "/abs.db" },
    { file: "C:evil.db" },
    { file: "" },
    { busyTimeoutMs: -1 },
    { busyTimeoutMs: 1.5 },
    { retentionDays: -1 },
    { retentionDays: 36501 },
    { retentionDays: "90" },
    { maxEntries: -1 },
    { maxEntries: 10000001 },
    { maxBytes: -5 },
    { flushTimeoutMs: 0 },
    { flushTimeoutMs: 60001 },
    { logger: "not-a-function" },
    { secrets: [123] },
  ];
  for (const config of bad) {
    assert.throws(
      () => resolveMessagesSettings(config),
      (error) => {
        assert.match(error.message, /^messages-builtin: /);
        assert.equal(error.message.includes("escape.db"), false);
        assert.equal(error.message.includes("123"), false);
        return true;
      },
    );
  }
  assert.throws(() => resolveMessagesSettings(null), /config must be an object/);
});

test("missing host, duplicate registration and manifest metadata are handled", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
  const ctx = createContext();
  assert.throws(() => messagesBuiltinModule.apply(ctx, {}), /missing host@1 service/);
  const pendingCtx = createContext();
  const pending = pendingCtx.plugin(messagesBuiltinModule, {});
  assert.equal(pending.state, "PENDING");
  await pendingCtx.dispose();

  await withTempDir(async (dir) => {
    const env = startMessages(dir);
    try {
      assert.throws(() => env.ctx.plugin(messagesBuiltinModule, { file: "messages.db" }), /already registered/);
    } finally {
      await env.ctx.dispose();
    }
  });
});

test("messages-builtin shares one SQLite file with storage-sqlite and session-builtin in any order", async () => {
  const orders = [
    [storageSqliteModule, sessionBuiltinModule, messagesBuiltinModule],
    [messagesBuiltinModule, storageSqliteModule, sessionBuiltinModule],
    [sessionBuiltinModule, messagesBuiltinModule, storageSqliteModule],
  ];
  for (const order of orders) {
    await withTempDir(async (dir) => {
      const ctx = createContext();
      ctx.plugin(hostNodeModule, { dataDir: dir });
      for (const mod of order) {
        const fiber = ctx.plugin(mod, { file: "shared.db" });
        assert.equal(fiber.state, "ACTIVE");
      }
      try {
        await ctx.get(CONTRACTS.storageKv).set("ns", "k", "v");
        await ctx.get(CONTRACTS.session).append("scp2_scope", { role: "user", content: "session text", at: 10 });
        await ctx.get(MESSAGES_SERVICE).append(appendInput({ scopeId: "scp2_scope", content: "archived text" }));
        assert.equal(await ctx.get(CONTRACTS.storageKv).get("ns", "k"), "v");
        assert.deepEqual((await ctx.get(CONTRACTS.session).history("scp2_scope")).map((e) => e.content), ["session text"]);
        assert.equal((await ctx.get(MESSAGES_SERVICE).list({ scopeId: "scp2_scope" })).length, 1);
        const raw = ctx.get(CONTRACTS.host).sql.open("shared.db");
        try {
          const tables = raw.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC").map((r) => r.name);
          for (const table of ["kv", "message_attachments", "messages", "messages_fts", "roost_schema_migrations", "session_messages", "sessions"]) {
            assert.ok(tables.includes(table), `missing table ${table}`);
          }
          const migrations = raw.all(`SELECT module, version FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY module ASC`);
          assert.deepEqual(migrations, [
            { module: MESSAGES_MODULE_NAME, version: MESSAGES_SCHEMA_VERSION },
            { module: "session-builtin", version: 1 },
            { module: "storage-sqlite", version: 1 },
          ]);
          assert.equal(raw.get("PRAGMA user_version").user_version, 1);
        } finally {
          raw.close();
        }
      } finally {
        await ctx.dispose();
      }
    });
  }
});

test("newer schema versions and corrupt databases fail closed without overwriting data", async () => {
  await withTempDir(async (dir) => {
    const raw = openRaw(dir);
    raw.exec("CREATE TABLE messages (seq INTEGER PRIMARY KEY, id TEXT, content TEXT)");
    raw.run("INSERT INTO messages(seq, id, content) VALUES (?, ?, ?)", [1, "keep", "preserved"]);
    raw.exec(`CREATE TABLE ${SCHEMA_MIGRATIONS_TABLE} (module TEXT PRIMARY KEY, version INTEGER NOT NULL)`);
    raw.run(`INSERT INTO ${SCHEMA_MIGRATIONS_TABLE}(module, version) VALUES (?, ?)`, [MESSAGES_MODULE_NAME, 2]);
    raw.exec("PRAGMA user_version = 1");
    raw.close();
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    try {
      assert.throws(() => ctx.plugin(messagesBuiltinModule, { file: "messages.db" }), /database schema version 2 is newer/);
      const check = ctx.get(CONTRACTS.host).sql.open("messages.db");
      try {
        assert.equal(check.get("SELECT content FROM messages WHERE id = 'keep'").content, "preserved");
        assert.equal(check.get(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE module = ?`, [MESSAGES_MODULE_NAME]).version, 2);
      } finally {
        check.close();
      }
    } finally {
      await ctx.dispose();
    }
  });

  await withTempDir(async (dir) => {
    const raw = openRaw(dir);
    raw.exec("CREATE TABLE messages (x TEXT); INSERT INTO messages(x) VALUES ('keep'); PRAGMA user_version = 42;");
    raw.close();
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    try {
      assert.throws(() => ctx.plugin(messagesBuiltinModule, { file: "messages.db" }), /schema version 42 is newer/);
      const check = ctx.get(CONTRACTS.host).sql.open("messages.db");
      try {
        assert.equal(check.get("SELECT x FROM messages").x, "keep");
        assert.equal(check.get("PRAGMA user_version").user_version, 42);
        assert.equal(check.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [SCHEMA_MIGRATIONS_TABLE]), undefined);
      } finally {
        check.close();
      }
    } finally {
      await ctx.dispose();
    }
  });

  await withTempDir(async (dir) => {
    const file = join(dir, "messages.db");
    const garbage = "this is definitely not a sqlite database file";
    writeFileSync(file, garbage);
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    try {
      assert.throws(
        () => ctx.plugin(messagesBuiltinModule, { file: "messages.db" }),
        /messages-builtin: database "messages\.db" is corrupt or unreadable/,
      );
      assert.equal(readFileSync(file, "utf8"), garbage);
    } finally {
      await ctx.dispose();
    }
  });
});

test("schema setup is idempotent and FTS setup does not duplicate rows", async () => {
  await withTempDir(async (dir) => {
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const db = runtime.host.sql.open("messages.db");
    try {
      ensureMessagesSchema(db);
      ensureMessagesSchema(db);
      assert.equal(db.get(`SELECT COUNT(*) AS count FROM ${SCHEMA_MIGRATIONS_TABLE}`).count, 1);
      db.run(
        `INSERT INTO messages(id, external_id, platform, bot_id, scope_id, channel_type, sender_id, direction, content, content_bytes, created_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["m1", "e1", "local", "bot", "scope-a", "private", "u1", "in", "idempotent text", 15, 1, 1],
      );
      assert.equal(setupMessagesFts(db), true);
      assert.equal(setupMessagesFts(db), true);
      assert.equal(db.get("SELECT COUNT(*) AS count FROM messages_fts").count, 1);
    } finally {
      db.close();
      runtime.closeAll();
    }
  });
});

test("service dispose flushes pending writes, is idempotent and rejects later calls", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = startMessages(dir);
    const pending = service.append(appendInput({ externalId: "flush-me", content: "flushed" }));
    await Promise.all([service.dispose(), service.dispose()]);
    await pending;
    for (const call of [
      () => service.append(appendInput()),
      () => service.list({ scopeId: "scope-a" }),
      () => service.search({ scopeId: "scope-a", query: "flushed" }),
      () => service.stats(),
      () => service.deleteScope("scope-a"),
      () => service.deleteMessage("x"),
      () => service.sweep(),
    ]) {
      await expectRejects(call(), /service is closed/);
    }
    await ctx.dispose();
    const reopened = openServiceDirect(dir);
    try {
      const entries = await reopened.service.list({ scopeId: "scope-a" });
      assert.equal(entries.length, 1);
      assert.equal(entries[0].externalId, "flush-me");
    } finally {
      await reopened.cleanup();
    }
  });
});

test("module dispose removes listeners so later events do not write, log or throw", async () => {
  await withTempDir(async (dir) => {
    const logs = [];
    const { ctx, fiber, service } = startMessages(dir, { logger: (line) => logs.push(line) });
    ctx.emit("message.received", inboundMessage({ id: "before-dispose" }));
    await waitFor(async () => (await service.stats()).count === 1, "initial archive");
    await fiber.dispose();
    assert.equal(ctx.has(MESSAGES_SERVICE), false);
    const before = logs.length;
    assert.doesNotThrow(() => ctx.emit("message.received", inboundMessage({ id: "after-dispose" })));
    assert.doesNotThrow(() => ctx.emit("message.delivered", { platform: "local", botId: "b", scopeId: "s", senderId: "b", content: "x" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(logs.length, before);
    const raw = openRaw(dir);
    try {
      assert.equal(raw.get("SELECT COUNT(*) AS count FROM messages").count, 1);
    } finally {
      raw.close();
    }
    await ctx.dispose();
    assert.equal(ctx.fibers.length, 0);
  });
});

test("direct apply cleanup removes listeners and service registration", async () => {
  await withTempDir(async (dir) => {
    const logs = [];
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    const cleanup = messagesBuiltinModule.apply(ctx, { file: "messages.db", logger: (line) => logs.push(line) });
    assert.equal(typeof cleanup, "function");
    const service = ctx.get(MESSAGES_SERVICE);
    assert.ok(service);
    ctx.emit("message.received", inboundMessage({ id: "direct-1" }));
    await waitFor(async () => (await service.stats()).count === 1, "direct archive");
    await cleanup();
    assert.equal(ctx.has(MESSAGES_SERVICE), false);
    const before = logs.length;
    ctx.emit("message.received", inboundMessage({ id: "direct-2" }));
    ctx.emit("message.delivered", { platform: "local", botId: "b", scopeId: "s", senderId: "b", content: "x" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(logs.length, before);
    await ctx.dispose();
    const raw = openRaw(dir);
    try {
      assert.equal(raw.get("SELECT COUNT(*) AS count FROM messages").count, 1);
    } finally {
      raw.close();
    }
  });
});

test("concurrent appends and queries serialize deterministically and dedupe races", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir);
    try {
      const jobs = [];
      for (let index = 0; index < 20; index += 1) {
        jobs.push(service.append(appendInput({ externalId: `c-${index}`, content: `concurrent item ${index}` })));
        jobs.push(service.list({ scopeId: "scope-a" }));
        jobs.push(service.search({ scopeId: "scope-a", query: "concurrent" }));
      }
      await Promise.all(jobs);
      const all = await service.list({ scopeId: "scope-a", limit: 200 });
      assert.equal(all.length, 20);
      assert.equal(new Set(all.map((entry) => entry.seq)).size, 20);
      assert.deepEqual(all.map((entry) => entry.seq), [...all.map((entry) => entry.seq)].sort((a, b) => b - a));
      const [first, second] = await Promise.all([
        service.append(appendInput({ externalId: "race", content: "race body" })),
        service.append(appendInput({ externalId: "race", content: "race body duplicate" })),
      ]);
      assert.equal([first.deduped, second.deduped].filter(Boolean).length, 1);
      assert.equal((await service.search({ scopeId: "scope-a", query: "race" })).length, 1);
    } finally {
      await cleanup();
    }
  });
});

function busyDb(real, failures) {
  let remaining = failures;
  let beginAttempts = 0;
  return {
    get closed() {
      return real.closed;
    },
    exec(sql) {
      if (sql === "BEGIN IMMEDIATE") {
        beginAttempts += 1;
        if (remaining > 0) {
          remaining -= 1;
          throw new Error("SQLITE_BUSY: database is locked");
        }
      }
      return real.exec(sql);
    },
    run(sql, params) {
      return real.run(sql, params);
    },
    get(sql, params) {
      return real.get(sql, params);
    },
    all(sql, params) {
      return real.all(sql, params);
    },
    close() {
      real.close();
    },
    get beginAttempts() {
      return beginAttempts;
    },
  };
}

test("busy transactions retry a bounded number of times and then fail readably", async () => {
  await withTempDir(async (dir) => {
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const real = runtime.host.sql.open("messages.db");
    try {
      ensureMessagesSchema(real);
      setupMessagesFts(real);
      const flaky = busyDb(real, 1);
      const host = { ...runtime.host, sleep: async () => undefined };
      const service = createMessagesService(host, flaky, resolveMessagesSettings({ file: "messages.db" }), { ftsAvailable: true });
      try {
        const result = await service.append(appendInput({ content: "retry success" }));
        assert.equal(result.deduped, false);
        assert.equal(flaky.beginAttempts, 2);
        assert.equal((await service.stats()).count, 1);
      } finally {
        await service.dispose();
      }
      const stuck = busyDb(real, 10);
      const stuckService = createMessagesService(host, stuck, resolveMessagesSettings({ file: "messages.db" }), { ftsAvailable: true });
      try {
        await expectRejects(stuckService.append(appendInput({ content: "retry failure" })), /messages-builtin: append failed/);
        assert.equal(stuck.beginAttempts, 3);
      } finally {
        await stuckService.dispose();
      }
    } finally {
      runtime.closeAll();
    }
  });
});

test("closed underlying database fails closed with readable errors", async () => {
  await withTempDir(async (dir) => {
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const db = runtime.host.sql.open("messages.db");
    ensureMessagesSchema(db);
    setupMessagesFts(db);
    const service = createMessagesService(runtime.host, db, resolveMessagesSettings({ file: "messages.db" }), { ftsAvailable: true });
    db.close();
    await expectRejects(service.append(appendInput()), /messages-builtin: append failed/);
    await expectRejects(service.list({ scopeId: "scope-a" }), /messages-builtin: list failed/);
    await expectRejects(service.search({ scopeId: "scope-a", query: "x" }), /messages-builtin: search failed/);
    await service.dispose().catch(() => undefined);
    runtime.closeAll();
  });
});

test("append input validation rejects malformed entries without echoing content", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir);
    try {
      const badInputs = [
        null,
        {},
        appendInput({ direction: "sideways" }),
        appendInput({ content: 123 }),
        appendInput({ platform: "" }),
        appendInput({ meta: [] }),
        appendInput({ meta: { big: "x".repeat(5000) } }),
        appendInput({ attachments: "no" }),
        appendInput({ attachments: Array.from({ length: 33 }, () => ({ kind: "image" })) }),
        appendInput({ attachments: [{ kind: "image", fileRef: "fil_bad" }] }),
        appendInput({ attachments: [{ kind: "image", size: -1 }] }),
        appendInput({ createdAt: Number.NaN }),
      ];
      for (const input of badInputs) {
        await expectRejects(service.append(input), /^messages-builtin: /);
      }
      const valid = await service.append(
        appendInput({ content: "valid", attachments: [{ kind: "image", fileRef: FILEREF, width: 2, height: 3 }] }),
      );
      assert.equal(valid.entry.attachments[0].fileRef, FILEREF);
    } finally {
      await cleanup();
    }
  });
});

test("query results and nested metadata are frozen and immutable", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir);
    try {
      await service.append(
        appendInput({
          externalId: "frozen",
          content: "immutable result",
          meta: { nested: { a: 1 }, tags: ["x"] },
          attachments: [{ kind: "image", filename: "a.png", meta: { nested: true } }],
        }),
      );
      const list = await service.list({ scopeId: "scope-a" });
      assert.equal(Object.isFrozen(list), true);
      assert.equal(Object.isFrozen(list[0]), true);
      assert.equal(Object.isFrozen(list[0].attachments), true);
      assert.equal(Object.isFrozen(list[0].attachments[0]), true);
      assert.equal(Object.isFrozen(list[0].attachments[0].meta), true);
      assert.equal(Object.isFrozen(list[0].meta), true);
      assert.equal(Object.isFrozen(list[0].meta.nested), true);
      assert.throws(() => {
        list[0].meta.nested.a = 2;
      }, TypeError);
      const hits = await service.search({ scopeId: "scope-a", query: "immutable" });
      assert.equal(Object.isFrozen(hits), true);
      assert.equal(Object.isFrozen(hits[0]), true);
      assert.equal(Object.isFrozen(await service.stats()), true);
      assert.equal(Object.isFrozen(await service.sweep({ dryRun: true })), true);
      assert.equal(Object.isFrozen(await service.deleteScope("scope-a")), true);
    } finally {
      await cleanup();
    }
  });
});
