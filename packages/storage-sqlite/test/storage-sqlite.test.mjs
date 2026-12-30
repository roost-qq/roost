// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS, validateManifest } from "@roost/sdk";
import { createNodeHost, hostNodeModule } from "@roost/host-node";
import { STORAGE_SCHEMA_VERSION, storageSqliteModule } from "../src/index.ts";

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-storage-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function start(dir, config = {}) {
  const ctx = createContext();
  ctx.plugin(hostNodeModule, { dataDir: dir });
  const fiber = ctx.plugin(storageSqliteModule, config);
  const service = ctx.get(CONTRACTS.storageKv);
  return { ctx, fiber, service };
}

test("kv supports set/get/delete/list/clear with namespace isolation", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    try {
      await service.set("alpha", "b", "2");
      await service.set("alpha", "a", "1");
      await service.set("alpha", "a", "updated");
      await service.set("beta", "a", "other");
      assert.equal(await service.get("alpha", "a"), "updated");
      assert.equal(await service.get("alpha", "missing"), undefined);
      assert.deepEqual(await service.list("alpha"), [
        { key: "a", value: "updated" },
        { key: "b", value: "2" },
      ]);
      assert.deepEqual(await service.list("alpha", "b"), [{ key: "b", value: "2" }]);
      assert.deepEqual(await service.list("alpha", "z"), []);
      assert.equal(await service.delete("alpha", "b"), true);
      assert.equal(await service.delete("alpha", "b"), false);
      assert.deepEqual(await service.list("alpha"), [{ key: "a", value: "updated" }]);
      await service.clear("alpha");
      assert.deepEqual(await service.list("alpha"), []);
      assert.deepEqual(await service.list("beta"), [{ key: "a", value: "other" }]);
      await service.clear();
      assert.deepEqual(await service.list("beta"), []);
      await assert.rejects(() => service.set("", "k", "v"), /namespace must be a non-empty string/);
      await assert.rejects(() => service.set("alpha", "", "v"), /key must be a non-empty string/);
      await assert.rejects(() => service.set("alpha", "k", 42), /value must be a string/);
      await assert.rejects(() => service.list("alpha", 7), /prefix must be a string/);
    } finally {
      await ctx.dispose();
    }
  });
});

test("kv persists across module instances and records schema version 1", async () => {
  await withTempDir(async (dir) => {
    const first = start(dir);
    await first.service.set("ns", "k", "v1");
    await first.ctx.dispose();
    const host = createNodeHost({ dataDir: dir });
    const raw = host.sql.open("storage.db");
    try {
      assert.equal(raw.get("PRAGMA user_version").user_version, STORAGE_SCHEMA_VERSION);
    } finally {
      raw.close();
    }
    const second = start(dir);
    try {
      assert.equal(await second.service.get("ns", "k"), "v1");
    } finally {
      await second.ctx.dispose();
    }
  });
});

test("kv refuses a database with a newer schema version and preserves it", async () => {
  await withTempDir(async (dir) => {
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    const host = ctx.get(CONTRACTS.host);
    const raw = host.sql.open("storage.db");
    raw.exec("PRAGMA user_version = 999");
    raw.close();
    assert.throws(() => ctx.plugin(storageSqliteModule, { file: "storage.db" }), /storage-sqlite: database schema version 999 is newer/);
    const check = host.sql.open("storage.db");
    try {
      assert.equal(check.get("PRAGMA user_version").user_version, 999);
    } finally {
      check.close();
    }
    await ctx.dispose();
  });
});

test("kv reports a corrupt file clearly without overwriting it", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "storage.db");
    const garbage = Buffer.from("this is not a sqlite database file at all", "utf8");
    writeFileSync(file, garbage);
    const ctx = createContext();
    ctx.plugin(hostNodeModule, { dataDir: dir });
    assert.throws(
      () => ctx.plugin(storageSqliteModule, { file: "storage.db" }),
      /storage-sqlite: database "storage.db" is corrupt or unreadable/,
    );
    assert.deepEqual(readFileSync(file), garbage);
    await ctx.dispose();
  });
});

test("kv close is idempotent and dispose closes the service and database", async () => {
  await withTempDir(async (dir) => {
    const { ctx, service } = start(dir);
    await service.set("ns", "k", "v");
    await service.close();
    await service.close();
    await assert.rejects(() => service.get("ns", "k"), /storage-sqlite: service is closed/);
    await assert.rejects(() => service.set("ns", "k", "v2"), /storage-sqlite: service is closed/);
    await assert.rejects(() => service.clear(), /storage-sqlite: service is closed/);
    await ctx.dispose();
    assert.equal(ctx.get(CONTRACTS.storageKv), undefined);
  });
});

test("storage module waits for host@1 and fails clearly when applied without it", async () => {
  await withTempDir(async (dir) => {
    const ctx = createContext();
    const fiber = ctx.plugin(storageSqliteModule, { file: "pending.db" });
    assert.equal(fiber.state, "PENDING");
    assert.equal(ctx.get(CONTRACTS.storageKv), undefined);
    const host = createNodeHost({ dataDir: dir });
    ctx.provide(CONTRACTS.host, host);
    assert.equal(fiber.state, "ACTIVE");
    const service = ctx.get(CONTRACTS.storageKv);
    await service.set("ns", "k", "v");
    assert.equal(await service.get("ns", "k"), "v");
    await ctx.dispose();
    assert.throws(
      () => storageSqliteModule.apply({ get: () => undefined }, {}),
      /storage-sqlite: missing host@1 service/,
    );
  });
});

test("storage manifest validates and config accepts busyTimeoutMs", async () => {
  await withTempDir(async (dir) => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    assert.deepEqual(validateManifest(manifest), { ok: true, errors: [] });
    assert.equal(manifest.name, "storage-sqlite");
    assert.equal(manifest.kind, "storage");
    assert.deepEqual(manifest.provides, ["storage.kv@1"]);
    assert.deepEqual(manifest.permissions, ["storage"]);
    assert.equal(manifest.license, "MPL-2.0");
    const { ctx, service } = start(dir, { file: "busy.db", busyTimeoutMs: 250 });
    try {
      await service.set("ns", "k", "v");
      assert.equal(await service.get("ns", "k"), "v");
    } finally {
      await ctx.dispose();
    }
    const ctx2 = createContext();
    ctx2.plugin(hostNodeModule, { dataDir: dir });
    assert.throws(() => ctx2.plugin(storageSqliteModule, { busyTimeoutMs: 1.5 }), /busyTimeoutMs must be a non-negative integer/);
    await ctx2.dispose();
  });
});
