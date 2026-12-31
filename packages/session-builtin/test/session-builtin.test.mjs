// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS, validateManifest } from "@roost/sdk";
import { createNodeHost, hostNodeModule } from "@roost/host-node";
import { SESSION_SCHEMA_VERSION, decodeScopeId, resolveScopeId, sessionBuiltinModule } from "../src/index.ts";
import { SCHEMA_MIGRATIONS_TABLE, SESSION_MODULE_NAME, ensureSessionSchema } from "../src/schema.ts";
import { createSessionService } from "../src/service.ts";

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-session-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function start(dir, config = {}) {
  const ctx = createContext();
  ctx.plugin(hostNodeModule, { dataDir: dir });
  const fiber = ctx.plugin(sessionBuiltinModule, config);
  const service = ctx.get(CONTRACTS.session);
  return { ctx, fiber, service };
}

test("append and history preserve order, ids, seq and optional fields", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    try {
      const first = await service.append("scp_a", {
        role: "system",
        content: "be helpful",
        at: 1000,
      });
      assert.equal(first.length, 1);
      assert.equal(first[0].seq, 1);
      assert.equal(first[0].scopeId, "scp_a");
      assert.equal(typeof first[0].id, "string");
      assert.ok(first[0].id.length > 0);

      const batch = await service.append("scp_a", [
        {
          role: "user",
          content: "hello",
          segments: [{ type: "text", text: "hello" }],
          origin: { platform: "qq", botAccount: "bot", channelId: "g1", senderId: "u1" },
          meta: { trace: "t1" },
          at: 2000,
        },
        { role: "assistant", content: "hi there", at: 3000 },
      ]);
      assert.deepEqual(batch.map((entry) => entry.seq), [2, 3]);
      assert.deepEqual(batch[0].segments, [{ type: "text", text: "hello" }]);
      assert.deepEqual(batch[0].origin, { platform: "qq", botAccount: "bot", channelId: "g1", senderId: "u1" });
      assert.deepEqual(batch[0].meta, { trace: "t1" });
      const auto = await service.append("scp_a", { role: "user", content: "no timestamp" });
      assert.equal(typeof auto[0].at, "number");

      const history = await service.history("scp_a");
      assert.deepEqual(history.map((entry) => entry.seq), [1, 2, 3, 4]);
      assert.deepEqual(history.map((entry) => entry.content), ["be helpful", "hello", "hi there", "no timestamp"]);
      assert.equal(new Set(history.map((entry) => entry.id)).size, 4);
      assert.deepEqual(await service.history("unknown-scope"), []);
    } finally {
      await ctx.dispose();
    }
  });
});

test("scopes are isolated and reset clears only the target scope", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    try {
      await service.append("scope_b", { role: "user", content: "b1", at: 10 });
      await service.append("scope_a", { role: "user", content: "a1", at: 20 });
      await service.append("scope_a", { role: "assistant", content: "a2", at: 30 });
      await service.append("scope_b", { role: "user", content: "b2", at: 40 });
      assert.deepEqual(await service.scopes(), ["scope_a", "scope_b"]);
      assert.deepEqual((await service.history("scope_a")).map((entry) => entry.content), ["a1", "a2"]);
      assert.deepEqual((await service.history("scope_b")).map((entry) => entry.content), ["b1", "b2"]);
      const statsA = await service.stats("scope_a");
      assert.deepEqual(statsA, { scopeId: "scope_a", count: 2, firstAt: 20, lastAt: 30, resetCount: 0 });
      await service.reset("scope_a");
      assert.deepEqual(await service.history("scope_a"), []);
      assert.deepEqual((await service.history("scope_b")).map((entry) => entry.content), ["b1", "b2"]);
      assert.deepEqual(await service.stats("scope_a"), {
        scopeId: "scope_a",
        count: 0,
        firstAt: null,
        lastAt: null,
        resetCount: 1,
      });
    } finally {
      await ctx.dispose();
    }
  });
});

test("reset increments resetCount, creates missing rows and stats handles unknown scopes", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    try {
      assert.deepEqual(await service.stats("missing"), {
        scopeId: "missing",
        count: 0,
        firstAt: null,
        lastAt: null,
        resetCount: 0,
      });
      await service.reset("empty-scope");
      assert.deepEqual(await service.stats("empty-scope"), {
        scopeId: "empty-scope",
        count: 0,
        firstAt: null,
        lastAt: null,
        resetCount: 1,
      });
      await service.reset("empty-scope");
      assert.equal((await service.stats("empty-scope")).resetCount, 2);
      await service.append("empty-scope", { role: "user", content: "again" });
      assert.equal((await service.stats("empty-scope")).resetCount, 2);
      await service.reset("empty-scope");
      assert.equal((await service.stats("empty-scope")).resetCount, 3);
      assert.deepEqual(await service.history("empty-scope"), []);
      assert.deepEqual(await service.scopes(), ["empty-scope"]);
    } finally {
      await ctx.dispose();
    }
  });
});

test("history applies limit, maxMessages, maxChars, system rules and window config", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir, { window: { maxMessages: 3, maxChars: 100 } });
    try {
      await service.append("win", [
        { role: "system", content: "sys" },
        { role: "user", content: "u1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "u2" },
        { role: "assistant", content: "a2" },
      ]);
      const limited = await service.history("win", { limit: 2 });
      assert.deepEqual(limited.map((entry) => entry.content), ["u2", "a2"]);
      const merged = await service.history("win", { maxMessages: 10 });
      assert.deepEqual(merged.map((entry) => entry.content), ["sys", "a1", "u2", "a2"]);
      const noSystem = await service.history("win", { includeSystem: false });
      assert.deepEqual(noSystem.map((entry) => entry.content), ["a1", "u2", "a2"]);
      const charBudget = await service.history("win", { maxChars: 5, includeSystem: false });
      assert.deepEqual(charBudget.map((entry) => entry.content), ["u2", "a2"]);
      const zeroLimit = await service.history("win", { limit: 0 });
      assert.deepEqual(zeroLimit, []);
    } finally {
      await ctx.dispose();
    }
  });
});

test("resolveScopeId is deterministic, opaque and separates platform/bot/container", () => {
  const group = { platform: "qq", botAccount: "bot-1", container: { kind: "group", id: "g1" } };
  const groupId = resolveScopeId(group);
  assert.ok(groupId.startsWith("scp2_"));
  assert.equal(groupId.includes(":"), false);
  assert.equal(resolveScopeId(group), groupId);
  assert.notEqual(resolveScopeId({ ...group, platform: "telegram" }), groupId);
  assert.notEqual(resolveScopeId({ ...group, botAccount: "bot-2" }), groupId);
  assert.notEqual(resolveScopeId({ ...group, container: { kind: "group", id: "g2" } }), groupId);

  const dm = { platform: "qq", botAccount: "bot-1", container: { kind: "dm", id: "channel-1" }, peerId: "peer-a" };
  const dmPeer = resolveScopeId(dm);
  assert.notEqual(dmPeer, groupId);
  assert.notEqual(dmPeer, resolveScopeId(dm, { container: "per-chat", dmScope: "per-channel" }));
  assert.equal(resolveScopeId(dm), resolveScopeId({ ...dm }));
  assert.equal(resolveScopeId({ ...dm, peerId: undefined, senderId: "peer-a" }), dmPeer);
  assert.equal(resolveScopeId({ ...dm, peerId: undefined, senderId: undefined }), resolveScopeId({
    platform: "qq",
    botAccount: "bot-1",
    container: { kind: "dm", id: "channel-1" },
    peerId: "channel-1",
  }));
  assert.notEqual(resolveScopeId(dm, { dmScope: "per-channel" }), resolveScopeId(dm, { dmScope: "per-channel-peer" }));
  assert.throws(() => resolveScopeId(group, { container: "per-thread" }), /not supported in 0.1/);
  assert.throws(() => resolveScopeId(dm, { dmScope: "main" }), /not supported in 0.1/);
  assert.throws(() => resolveScopeId({ ...group, platform: "" }), /platform must be a non-empty string/);
  assert.throws(() => resolveScopeId(null), /chat must be an object/);
});

test("session history survives cold start on the same database file", async () => {
  await withTempDir(async (dir) => {
    const first = start(dir);
    await first.service.append("cold", { role: "user", content: "persist me", at: 55 });
    await first.ctx.dispose();
    const host = createNodeHost({ dataDir: dir });
    const raw = host.sql.open("sessions.db");
    try {
      assert.equal(raw.get("PRAGMA user_version").user_version, SESSION_SCHEMA_VERSION);
    } finally {
      raw.close();
    }
    const second = start(dir);
    try {
      assert.deepEqual((await second.service.history("cold")).map((entry) => entry.content), ["persist me"]);
      assert.deepEqual(await second.service.scopes(), ["cold"]);
      assert.equal((await second.service.stats("cold")).count, 1);
    } finally {
      await second.ctx.dispose();
    }
  });
});

test("session store refuses newer schema versions and corrupt files without overwriting", async () => {
  await withTempDir(async (dir) => {
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    const host = ctx.get(CONTRACTS.host);
    const raw = host.sql.open("sessions.db");
    raw.exec("PRAGMA user_version = 42");
    raw.close();
    assert.throws(
      () => ctx.plugin(sessionBuiltinModule, { file: "sessions.db" }),
      /session-builtin: database schema version 42 is newer/,
    );
    const check = host.sql.open("sessions.db");
    try {
      assert.equal(check.get("PRAGMA user_version").user_version, 42);
    } finally {
      check.close();
    }
    await ctx.dispose();
  });
  await withTempDir(async (dir) => {
    const file = join(dir, "sessions.db");
    const garbage = Buffer.from("not a database, just garbage bytes", "utf8");
    writeFileSync(file, garbage);
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    assert.throws(
      () => ctx.plugin(sessionBuiltinModule, { file: "sessions.db" }),
      /session-builtin: database "sessions.db" is corrupt or unreadable/,
    );
    assert.deepEqual(readFileSync(file), garbage);
    await ctx.dispose();
  });
});

test("concurrent appends on one scope serialize with contiguous seq and batches roll back", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    try {
      const results = await Promise.all(
        Array.from({ length: 25 }, (_, index) => service.append("busy", { role: "user", content: `m${index}` })),
      );
      assert.deepEqual(
        results.map((entries) => entries[0].seq).sort((a, b) => a - b),
        Array.from({ length: 25 }, (_, index) => index + 1),
      );
      const history = await service.history("busy");
      assert.deepEqual(
        history.map((entry) => entry.seq),
        Array.from({ length: 25 }, (_, index) => index + 1),
      );

      const circular = {};
      circular.self = circular;
      await assert.rejects(
        () =>
          service.append("busy", [
            { role: "user", content: "will-rollback" },
            { role: "assistant", content: "bad-meta", meta: circular },
          ]),
        /session-builtin: append failed/,
      );
      await assert.rejects(
        () =>
          service.append("busy", [
            { role: "user", content: "will-rollback-2" },
            { role: "bogus", content: "bad-role" },
          ]),
        /session-builtin: invalid role/,
      );
      assert.equal((await service.stats("busy")).count, 25);
      assert.equal((await service.history("busy")).length, 25);

      await Promise.all([
        service.append("other", { role: "user", content: "o1" }),
        service.append("busy", { role: "user", content: "m25" }),
        service.append("other", { role: "user", content: "o2" }),
      ]);
      assert.deepEqual((await service.history("other")).map((entry) => entry.seq), [1, 2]);
      assert.equal((await service.history("busy")).length, 26);
      assert.deepEqual(await service.append("busy", []), []);
    } finally {
      await ctx.dispose();
    }
  });
});

test("malformed JSON columns are tolerated without breaking history", async () => {
  await withTempDir(async (dir) => {
    const first = start(dir);
    await first.service.append("json-scope", {
      role: "user",
      content: "keep me",
      segments: [{ type: "text", text: "keep me" }],
      meta: { ok: true },
      origin: { platform: "qq", botAccount: "bot", channelId: "g1" },
    });
    await first.ctx.dispose();
    const host = createNodeHost({ dataDir: dir });
    const raw = host.sql.open("sessions.db");
    raw.run("UPDATE session_messages SET segments = ?, meta = ?, origin = ? WHERE scope_id = ?", [
      "{broken",
      "not-json",
      "{\"platform\":",
      "json-scope",
    ]);
    raw.close();
    const second = start(dir);
    try {
      const history = await second.service.history("json-scope");
      assert.equal(history.length, 1);
      assert.equal(history[0].content, "keep me");
      assert.equal(history[0].segments, undefined);
      assert.equal(history[0].meta, undefined);
      assert.equal(history[0].origin, undefined);
    } finally {
      await second.ctx.dispose();
    }
  });
});

test("closed service, pending host injection, config validation and manifest", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir, { file: "closed.db", busyTimeoutMs: 200 });
    await service.close();
    await service.close();
    await assert.rejects(() => service.history("x"), /session-builtin: service is closed/);
    await assert.rejects(() => service.append("x", { role: "user", content: "v" }), /session-builtin: service is closed/);
    await assert.rejects(() => service.reset("x"), /session-builtin: service is closed/);
    await assert.rejects(() => service.scopes(), /session-builtin: service is closed/);
    await assert.rejects(() => service.stats("x"), /session-builtin: service is closed/);
    await ctx.dispose();
    assert.equal(ctx.get(CONTRACTS.session), undefined);

    const pendingCtx = createContext();
    const fiber = pendingCtx.plugin(sessionBuiltinModule, { file: "pending.db" });
    assert.equal(fiber.state, "PENDING");
    assert.equal(pendingCtx.get(CONTRACTS.session), undefined);
    pendingCtx.provide(CONTRACTS.host, createNodeHost({ dataDir: dir }));
    assert.equal(fiber.state, "ACTIVE");
    await pendingCtx.dispose();

    assert.throws(
      () => sessionBuiltinModule.apply({ get: () => undefined }, {}),
      /session-builtin: missing host@1 service/,
    );
    const badCtx = createContext();
    badCtx.plugin(hostNodeModule, { dataDir: dir });
    assert.throws(
      () => badCtx.plugin(sessionBuiltinModule, { busyTimeoutMs: -5 }),
      /busyTimeoutMs must be a non-negative integer/,
    );
    await badCtx.dispose();

    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    assert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
    assert.equal(manifest.name, "session-builtin");
    assert.equal(manifest.kind, "feature");
    assert.deepEqual(manifest.provides, ["session@1"]);
    assert.deepEqual(manifest.permissions, ["storage"]);
    assert.equal(manifest.license, "MPL-2.0");
  });
});

test("reset is serialized with appends and reads wait for pending writes", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    try {
      const append = service.append("race", { role: "user", content: "before-reset" });
      const reset = service.reset("race");
      await Promise.all([append, reset]);
      assert.deepEqual(await service.history("race"), []);
      assert.equal((await service.stats("race")).resetCount, 1);

      const pending = Promise.all([
        service.append("race", { role: "user", content: "after-reset" }),
        service.append("race", { role: "assistant", content: "second" }),
      ]);
      const history = await service.history("race");
      const stats = await service.stats("race");
      await pending;
      assert.deepEqual(history.map((entry) => entry.content), ["after-reset", "second"]);
      assert.deepEqual(history.map((entry) => entry.seq), [1, 2]);
      assert.equal(stats.count, 2);
      assert.deepEqual(await service.scopes(), ["race"]);
    } finally {
      await ctx.dispose();
    }
  });
});

test("session module wraps generic open failures and tolerates cleanup close errors", async () => {
  await withTempDir(async (dir) => {
    mkdirSync(join(dir, "as-dir"));
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    assert.throws(
      () => ctx.plugin(sessionBuiltinModule, { file: "as-dir" }),
      /session-builtin: failed to open database "as-dir": host-node sql: open failed/,
    );
    await ctx.dispose();

    const fakeDb = {
      exec() {
        throw new Error("file is not a database");
      },
      run() {
        throw new Error("boom");
      },
      get() {
        throw new Error("file is not a database");
      },
      all() {
        throw new Error("boom");
      },
      close() {
        throw new Error("close failed");
      },
      closed: false,
    };
    const fakeCtx = { get: () => ({ sql: { open: () => fakeDb } }), provide: () => () => {} };
    assert.throws(
      () => sessionBuiltinModule.apply(fakeCtx, { file: "fake.db" }),
      /session-builtin: database "fake.db" is corrupt or unreadable/,
    );
  });
});

function failingSessionSchemaDb(calls) {
  return {
    get(sql) {
      calls.push(["get", sql]);
      return sql === "PRAGMA user_version" ? { user_version: 0 } : undefined;
    },
    exec(sql) {
      calls.push(["exec", sql]);
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS sessions")) throw new Error("disk full");
      if (sql === "ROLLBACK") throw new Error("rollback failed");
    },
    run(sql, params) {
      calls.push(["run", sql, params]);
    },
    all() {},
    close() {},
  };
}

function recordedSessionSchemaDb(calls) {
  return {
    get(sql) {
      calls.push(["get", sql]);
      if (sql === "PRAGMA user_version") return { user_version: 1 };
      if (sql.includes("sqlite_master")) return { name: SCHEMA_MIGRATIONS_TABLE };
      return { version: SESSION_SCHEMA_VERSION };
    },
    exec(sql) {
      calls.push(["exec", sql]);
    },
    run(sql, params) {
      calls.push(["run", sql, params]);
    },
    all() {},
    close() {},
  };
}

test("session schema rolls back failed migrations inside the transaction", () => {
  const calls = [];
  assert.throws(() => ensureSessionSchema(failingSessionSchemaDb(calls)), /disk full/);
  assert.ok(calls.some(([kind, sql]) => kind === "exec" && sql === "ROLLBACK"));
  assert.equal(calls.some(([kind, sql]) => kind === "exec" && sql.startsWith("PRAGMA user_version")), false);
  assert.equal(calls.some(([kind]) => kind === "run"), false);
});

test("session schema skips completed module records after BEGIN IMMEDIATE", () => {
  const concurrent = [];
  ensureSessionSchema(recordedSessionSchemaDb(concurrent));
  assert.deepEqual(
    concurrent.filter(([kind]) => kind === "exec").map(([, sql]) => sql),
    ["BEGIN IMMEDIATE", "COMMIT"],
  );
  assert.equal(concurrent.some(([kind]) => kind === "run"), false);
  const beginIndex = concurrent.findIndex(([kind, sql]) => kind === "exec" && sql === "BEGIN IMMEDIATE");
  const readIndex = concurrent.findIndex(([kind]) => kind === "get");
  assert.ok(beginIndex >= 0 && readIndex > beginIndex, "version checks happen after BEGIN IMMEDIATE");
});

test("session service wraps storage failures for history, stats, scopes and close", async () => {
  const host = { now: () => 1000, uuid: () => "u1" };
  const failing = createSessionService(host, {
    exec() {},
    run() {},
    get() {
      throw new Error("read exploded");
    },
    all() {
      throw new Error("scan exploded");
    },
    close() {
      throw new Error("close exploded");
    },
  });
  await assert.rejects(() => failing.history("s"), /session-builtin: history failed: scan exploded/);
  await assert.rejects(() => failing.stats("s"), /session-builtin: stats failed: read exploded/);
  await assert.rejects(() => failing.scopes(), /session-builtin: scopes failed: scan exploded/);
  await assert.rejects(() => failing.close(), /session-builtin: close failed: close exploded/);
});

test("session reset and append propagate original errors when rollback also fails", async () => {
  const host = { now: () => 1000, uuid: () => "u1" };
  const resetFails = createSessionService(host, {
    exec(sql) {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
    },
    run() {
      throw new Error("delete failed");
    },
    get() {
      return { user_version: 1 };
    },
    all() {
      return [];
    },
    close() {},
  });
  await assert.rejects(() => resetFails.reset("s"), /session-builtin: reset failed: delete failed/);

  const rollbackFails = createSessionService(host, {
    exec(sql) {
      if (sql === "ROLLBACK") throw new Error("rollback failed");
    },
    run() {},
    get(sql) {
      return sql.includes("MAX(seq)") ? { maxSeq: 0 } : undefined;
    },
    all() {
      return [];
    },
    close() {},
  });
  await assert.rejects(
    () => rollbackFails.append("s", { role: "bogus", content: "x" }),
    /session-builtin: invalid role/,
  );
});

test("resolveScopeId rejects unsupported group isolation policies before generating ids", () => {
  const group = { platform: "qq", botAccount: "bot-1", container: { kind: "group", id: "g1" } };
  assert.throws(
    () => resolveScopeId(group, { group: "per-member" }),
    /scope: group mode "per-member" is not supported in 0\.1/,
  );
  assert.throws(
    () => resolveScopeId(group, { group: "hybrid" }),
    /scope: group mode "hybrid" is not supported in 0\.1/,
  );
  assert.throws(
    () => resolveScopeId(group, { memoryScope: "member" }),
    /scope: memoryScope "member" is not supported in 0\.1/,
  );
  assert.throws(
    () => resolveScopeId(group, { threadInherit: "full" }),
    /scope: threadInherit "full" is not supported in 0\.1/,
  );
  assert.throws(
    () => resolveScopeId(group, { threadInherit: "none" }),
    /scope: threadInherit "none" is not supported in 0\.1/,
  );
});

test("resolveScopeId validates unsupported policy fields for private chats too", () => {
  const dm = { platform: "qq", botAccount: "bot-1", container: { kind: "dm", id: "c1" }, peerId: "peer-a" };
  assert.throws(
    () => resolveScopeId(dm, { group: "per-member" }),
    /scope: group mode "per-member" is not supported in 0\.1/,
  );
  assert.throws(
    () => resolveScopeId(dm, { memoryScope: "session" }),
    /scope: memoryScope "session" is not supported in 0\.1/,
  );
  assert.throws(
    () => resolveScopeId(dm, { threadInherit: "summary" }),
    /scope: threadInherit "summary" is not supported in 0\.1/,
  );
  assert.throws(() => resolveScopeId(dm, null), /scope: policy must be an object/);
});

test("resolveScopeId accepts explicit supported defaults with stable ids", () => {
  const group = { platform: "qq", botAccount: "bot-1", container: { kind: "group", id: "g1" } };
  const dm = { platform: "qq", botAccount: "bot-1", container: { kind: "dm", id: "c1" }, peerId: "peer-a" };
  const groupDefault = resolveScopeId(group);
  assert.equal(resolveScopeId(group, { container: "per-chat", dmScope: "per-channel-peer", group: "group-shared" }), groupDefault);
  assert.equal(resolveScopeId(group, { group: undefined, memoryScope: undefined, threadInherit: undefined }), groupDefault);
  const dmDefault = resolveScopeId(dm);
  assert.equal(resolveScopeId(dm, { container: "per-chat", dmScope: "per-channel-peer" }), dmDefault);
  assert.throws(() => resolveScopeId(group, { container: "per-thread" }), /scope: container mode "per-thread" is not supported in 0\.1/);
  assert.throws(() => resolveScopeId(group, { dmScope: "main" }), /scope: dmScope "main" is not supported in 0\.1/);
});

test("resolveScopeId distinguishes threads and includes parentId", () => {
  const base = { platform: "qq", botAccount: "bot-1", container: { kind: "thread", id: "t1", parentId: "g1" } };
  const withParent = resolveScopeId(base);
  const withoutParent = resolveScopeId({ ...base, container: { kind: "thread", id: "t1" } });
  const otherParent = resolveScopeId({ ...base, container: { kind: "thread", id: "t1", parentId: "g2" } });
  assert.ok(withParent.startsWith("scp2_"));
  assert.notEqual(withParent, withoutParent);
  assert.notEqual(withParent, otherParent);
  assert.deepEqual(decodeScopeId(withParent), {
    platform: "qq",
    botAccount: "bot-1",
    kind: "thread",
    tail: ["t1", "g1"],
  });
});

test("resolveScopeId v2 structured encoding prevents separator and control-character collisions", () => {
  const separatorCollisionA = {
    platform: "qq",
    botAccount: "bot\u001fgroup\u001fg1",
    container: { kind: "group", id: "x" },
  };
  const separatorCollisionB = {
    platform: "qq",
    botAccount: "bot",
    container: { kind: "group", id: "g1\u001fgroup\u001fx" },
  };
  assert.notEqual(resolveScopeId(separatorCollisionA), resolveScopeId(separatorCollisionB));

  const colonA = { platform: "qq", botAccount: "b:c", container: { kind: "group", id: "d" } };
  const colonB = { platform: "qq", botAccount: "b", container: { kind: "group", id: "c:d" } };
  assert.notEqual(resolveScopeId(colonA), resolveScopeId(colonB));

  const nulA = { platform: "qq", botAccount: "bot", container: { kind: "group", id: "a\u0000b" } };
  const nulB = { platform: "qq", botAccount: "bot", container: { kind: "group", id: "a" } };
  assert.notEqual(resolveScopeId(nulA), resolveScopeId(nulB));

  const newlineA = { platform: "qq", botAccount: "bot", container: { kind: "group", id: "a\nb" } };
  assert.notEqual(resolveScopeId(newlineA), resolveScopeId(nulB));

  const quotesA = { platform: "qq", botAccount: "bot", container: { kind: "group", id: '["a","b"]' } };
  const quotesB = { platform: "qq", botAccount: "bot", container: { kind: "group", id: '["a"]' } };
  assert.notEqual(resolveScopeId(quotesA), resolveScopeId(quotesB));

  const ids = new Set([
    resolveScopeId(separatorCollisionA),
    resolveScopeId(separatorCollisionB),
    resolveScopeId(colonA),
    resolveScopeId(colonB),
    resolveScopeId(nulA),
    resolveScopeId(nulB),
    resolveScopeId(newlineA),
    resolveScopeId(quotesA),
    resolveScopeId(quotesB),
  ]);
  assert.equal(ids.size, 9);
  for (const id of ids) assert.match(id, /^scp2_[A-Za-z0-9_-]+$/);
});

test("resolveScopeId v2 round-trips Unicode, NUL and lone surrogates deterministically", () => {
  const unicode = {
    platform: "平台:qq",
    botAccount: "机器人😀",
    container: { kind: "channel", id: "频道\u0000一" },
  };
  const unicodeId = resolveScopeId(unicode);
  assert.equal(resolveScopeId({ ...unicode, container: { ...unicode.container } }), unicodeId);
  assert.deepEqual(decodeScopeId(unicodeId), {
    platform: "平台:qq",
    botAccount: "机器人😀",
    kind: "channel",
    tail: ["频道\u0000一"],
  });

  const loneA = { platform: "qq\ud800", botAccount: "bot", container: { kind: "group", id: "g1" } };
  const loneB = { platform: "qq\ud801", botAccount: "bot", container: { kind: "group", id: "g1" } };
  const loneAId = resolveScopeId(loneA);
  assert.notEqual(loneAId, resolveScopeId(loneB));
  assert.equal(resolveScopeId(loneA), loneAId);
  assert.equal(decodeScopeId(loneAId).platform, "qq\ud800");

  const containerLone = { platform: "qq", botAccount: "bot", container: { kind: "group", id: "g\udc00" } };
  assert.notEqual(resolveScopeId(containerLone), resolveScopeId({ ...containerLone, container: { kind: "group", id: "g\udc01" } }));
  assert.equal(decodeScopeId(resolveScopeId(containerLone)).tail[0], "g\udc00");
});

test("resolveScopeId isolates platform, bot account, container and peer fields", () => {
  const group = { platform: "qq", botAccount: "bot-1", container: { kind: "group", id: "g1" } };
  const dm = { platform: "qq", botAccount: "bot-1", container: { kind: "dm", id: "channel-1" }, peerId: "peer-a" };
  assert.notEqual(resolveScopeId({ ...group, platform: "telegram" }), resolveScopeId(group));
  assert.notEqual(resolveScopeId({ ...group, botAccount: "bot-2" }), resolveScopeId(group));
  assert.notEqual(resolveScopeId({ ...group, container: { kind: "group", id: "g2" } }), resolveScopeId(group));
  assert.notEqual(resolveScopeId({ ...group, container: { kind: "channel", id: "g1" } }), resolveScopeId(group));
  assert.notEqual(resolveScopeId({ ...dm, peerId: "peer-b" }), resolveScopeId(dm));
  assert.notEqual(resolveScopeId({ ...dm, platform: "telegram" }), resolveScopeId(dm));
  assert.notEqual(resolveScopeId({ ...dm, botAccount: "bot-2" }), resolveScopeId(dm));
  assert.notEqual(
    resolveScopeId({ ...dm, container: { kind: "dm", id: "channel-2" } }, { dmScope: "per-channel" }),
    resolveScopeId(dm, { dmScope: "per-channel" }),
  );
  assert.deepEqual(decodeScopeId(resolveScopeId(dm)), {
    platform: "qq",
    botAccount: "bot-1",
    kind: "dm",
    tail: ["peer", "peer-a"],
  });
  assert.deepEqual(decodeScopeId(resolveScopeId(dm, { dmScope: "per-channel" })), {
    platform: "qq",
    botAccount: "bot-1",
    kind: "dm",
    tail: ["channel", "channel-1"],
  });
});

test("resolveScopeId rejects empty or malformed chat fields and decodeScopeId rejects legacy or malformed ids", () => {
  const base = { platform: "qq", botAccount: "bot-1", container: { kind: "group", id: "g1" } };
  assert.throws(() => resolveScopeId({ ...base, botAccount: "" }), /botAccount must be a non-empty string/);
  assert.throws(() => resolveScopeId({ ...base, container: { kind: "group", id: "" } }), /container\.id must be a non-empty string/);
  assert.throws(() => resolveScopeId({ ...base, container: { kind: "", id: "g1" } }), /container\.kind must be a non-empty string/);
  assert.throws(() => resolveScopeId({ ...base, container: null }), /chat\.container is required/);
  assert.throws(
    () => resolveScopeId({ platform: "qq", botAccount: "bot", container: { kind: "dm", id: "c1" }, peerId: "" }),
    /peerId must be a non-empty string/,
  );

  const legacyPayload = Buffer.from(["scp1", "qq", "bot-1", "group", "g1"].join("\u001f"), "utf8").toString("base64url");
  assert.equal(decodeScopeId(`scp_${legacyPayload}`), undefined);
  assert.equal(decodeScopeId(""), undefined);
  assert.equal(decodeScopeId("scp2_"), undefined);
  assert.equal(decodeScopeId("scp2_A"), undefined);
  assert.equal(decodeScopeId("scp2_!!!!"), undefined);
  assert.equal(decodeScopeId(`scp2_${Buffer.from("not-json").toString("base64url")}`), undefined);
  assert.equal(decodeScopeId(`scp2_${Buffer.from(JSON.stringify({ a: 1 })).toString("base64url")}`), undefined);
  assert.equal(
    decodeScopeId(`scp2_${Buffer.from(JSON.stringify(["scp1", "qq", "bot", "group", "g1"])).toString("base64url")}`),
    undefined,
  );
  assert.equal(decodeScopeId(`scp2_${Buffer.from(JSON.stringify(["scp2", "qq", "bot"])).toString("base64url")}`), undefined);
  assert.equal(decodeScopeId(`scp2_${Buffer.from([0xff, 0xff]).toString("base64url")}`), undefined);
  assert.equal(decodeScopeId(null), undefined);
});
