// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { createNodeHost, hostNodeModule } from "@roost/host-node";
import { SESSION_SCHEMA_VERSION, sessionBuiltinModule } from "../src/index.ts";
import {
  SCHEMA_MIGRATIONS_TABLE,
  SESSION_MODULE_NAME,
  ensureSessionSchema,
  readSessionUserVersion,
} from "../src/schema.ts";
import { STORAGE_SCHEMA_VERSION, storageSqliteModule } from "../../storage-sqlite/src/index.ts";
import {
  STORAGE_MODULE_NAME,
  ensureStorageSchema,
  readStorageUserVersion,
} from "../../storage-sqlite/src/schema.ts";

const SHARED_FILE = "shared.db";

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-shared-schema-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function openRaw(dir, file = SHARED_FILE) {
  return createNodeHost({ dataDir: dir }).sql.open(file);
}

function tableNames(db) {
  return db
    .all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
    .map((row) => row.name);
}

function migrationRows(db) {
  return db.all(`SELECT module, version FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY module ASC`);
}

function startHost(dir) {
  const ctx = createContext();
  ctx.plugin(hostNodeModule, { dataDir: dir });
  return ctx;
}

function startBoth(ctx, order) {
  for (const module of order) {
    const fiber = ctx.plugin(module, { file: SHARED_FILE });
    assert.equal(fiber.state, "ACTIVE");
  }
}

test("storage-sqlite and session-builtin share one SQLite file in either initialization order", async () => {
  for (const order of [
    [storageSqliteModule, sessionBuiltinModule],
    [sessionBuiltinModule, storageSqliteModule],
  ]) {
    await withTempDir(async (dir) => {
      const ctx = startHost(dir);
      try {
        startBoth(ctx, order);
        const kv = ctx.get(CONTRACTS.storageKv);
        const sessions = ctx.get(CONTRACTS.session);
        await kv.set("ns", "k", "v");
        await sessions.append("scp2_scope", { role: "user", content: "hello", at: 10 });
        assert.equal(await kv.get("ns", "k"), "v");
        assert.deepEqual((await sessions.history("scp2_scope")).map((entry) => entry.content), ["hello"]);
        const raw = ctx.get(CONTRACTS.host).sql.open(SHARED_FILE);
        try {
          assert.deepEqual(tableNames(raw), [
            "kv",
            "roost_schema_migrations",
            "session_messages",
            "sessions",
          ]);
          assert.deepEqual(migrationRows(raw), [
            { module: SESSION_MODULE_NAME, version: SESSION_SCHEMA_VERSION },
            { module: STORAGE_MODULE_NAME, version: STORAGE_SCHEMA_VERSION },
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

test("legacy storage-only database with user_version 1 is upgraded without data loss", async () => {
  await withTempDir(async (dir) => {
    const raw = openRaw(dir);
    raw.exec(`CREATE TABLE kv (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    )`);
    raw.run("INSERT INTO kv(namespace, key, value, updated_at) VALUES (?, ?, ?, ?)", ["legacy", "k", "keep", 7]);
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    const ctx = startHost(dir);
    try {
      startBoth(ctx, [storageSqliteModule, sessionBuiltinModule]);
      assert.equal(await ctx.get(CONTRACTS.storageKv).get("legacy", "k"), "keep");
      await ctx.get(CONTRACTS.session).append("scope", { role: "user", content: "new", at: 20 });
      const check = ctx.get(CONTRACTS.host).sql.open(SHARED_FILE);
      try {
        assert.deepEqual(migrationRows(check), [
          { module: SESSION_MODULE_NAME, version: 1 },
          { module: STORAGE_MODULE_NAME, version: 1 },
        ]);
        assert.equal(check.get("SELECT COUNT(*) AS count FROM kv").count, 1);
      } finally {
        check.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("legacy session-only database with user_version 1 is upgraded without data loss", async () => {
  await withTempDir(async (dir) => {
    const raw = openRaw(dir);
    raw.exec(`CREATE TABLE sessions (
      scope_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      reset_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE session_messages (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL REFERENCES sessions(scope_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      segments TEXT,
      origin TEXT,
      meta TEXT,
      at INTEGER NOT NULL,
      UNIQUE(scope_id, seq)
    );
    CREATE INDEX idx_session_messages_scope_seq ON session_messages(scope_id, seq);`);
    raw.run("INSERT INTO sessions(scope_id, created_at, updated_at, reset_count) VALUES (?, ?, ?, 0)", [
      "old-scope",
      1,
      2,
    ]);
    raw.run(
      "INSERT INTO session_messages(id, scope_id, seq, role, content, segments, origin, meta, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["m1", "old-scope", 1, "user", "legacy message", null, null, null, 3],
    );
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    const ctx = startHost(dir);
    try {
      startBoth(ctx, [sessionBuiltinModule, storageSqliteModule]);
      assert.deepEqual(
        (await ctx.get(CONTRACTS.session).history("old-scope")).map((entry) => entry.content),
        ["legacy message"],
      );
      await ctx.get(CONTRACTS.storageKv).set("ns", "k", "v");
      assert.equal(await ctx.get(CONTRACTS.storageKv).get("ns", "k"), "v");
      const check = ctx.get(CONTRACTS.host).sql.open(SHARED_FILE);
      try {
        assert.deepEqual(migrationRows(check), [
          { module: SESSION_MODULE_NAME, version: 1 },
          { module: STORAGE_MODULE_NAME, version: 1 },
        ]);
        assert.equal(check.get("SELECT COUNT(*) AS count FROM session_messages").count, 1);
      } finally {
        check.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("module migration records newer than target are refused and preserve tables and data", async () => {
  for (const scenario of [
    {
      module: storageSqliteModule,
      recordModule: STORAGE_MODULE_NAME,
      otherModule: SESSION_MODULE_NAME,
      legacyTable: "kv",
      legacySql: `CREATE TABLE kv (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (namespace, key))`,
      rowSql: "INSERT INTO kv(namespace, key, value, updated_at) VALUES ('ns', 'k', 'keep', 1)",
      error: /storage-sqlite: database schema version 2 is newer/,
    },
    {
      module: sessionBuiltinModule,
      recordModule: SESSION_MODULE_NAME,
      otherModule: STORAGE_MODULE_NAME,
      legacyTable: "sessions",
      legacySql: `CREATE TABLE sessions (scope_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reset_count INTEGER NOT NULL DEFAULT 0)`,
      rowSql: "INSERT INTO sessions(scope_id, created_at, updated_at, reset_count) VALUES ('keep', 1, 1, 0)",
      error: /session-builtin: database schema version 2 is newer/,
    },
  ]) {
    await withTempDir(async (dir) => {
      const raw = openRaw(dir);
      raw.exec(`${scenario.legacySql}; CREATE TABLE ${SCHEMA_MIGRATIONS_TABLE} (module TEXT PRIMARY KEY, version INTEGER NOT NULL);`);
      raw.exec(scenario.rowSql);
      raw.run(`INSERT INTO ${SCHEMA_MIGRATIONS_TABLE}(module, version) VALUES (?, ?)`, [scenario.recordModule, 2]);
      raw.run(`INSERT INTO ${SCHEMA_MIGRATIONS_TABLE}(module, version) VALUES (?, ?)`, [scenario.otherModule, 1]);
      raw.exec("PRAGMA user_version = 1");
      raw.close();

      const ctx = startHost(dir);
      try {
        assert.throws(() => ctx.plugin(scenario.module, { file: SHARED_FILE }), scenario.error);
        const check = ctx.get(CONTRACTS.host).sql.open(SHARED_FILE);
        try {
          assert.equal(check.get(`SELECT COUNT(*) AS count FROM ${scenario.legacyTable}`).count, 1);
          assert.deepEqual(migrationRows(check), [
            { module: SESSION_MODULE_NAME, version: scenario.recordModule === SESSION_MODULE_NAME ? 2 : 1 },
            { module: STORAGE_MODULE_NAME, version: scenario.recordModule === STORAGE_MODULE_NAME ? 2 : 1 },
          ]);
          assert.equal(check.get("PRAGMA user_version").user_version, 1);
        } finally {
          check.close();
        }
      } finally {
        await ctx.dispose();
      }
    });
  }
});

test("legacy global user_version above target is refused before creating migration tables", async () => {
  await withTempDir(async (dir) => {
    const raw = openRaw(dir);
    raw.exec(`CREATE TABLE kv (namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (namespace, key))`);
    raw.run("INSERT INTO kv(namespace, key, value, updated_at) VALUES (?, ?, ?, ?)", ["ns", "k", "keep", 1]);
    raw.exec("PRAGMA user_version = 42");
    raw.close();

    const ctx = startHost(dir);
    try {
      assert.throws(() => ctx.plugin(storageSqliteModule, { file: SHARED_FILE }), /storage-sqlite: database schema version 42 is newer/);
      assert.throws(() => ctx.plugin(sessionBuiltinModule, { file: SHARED_FILE }), /session-builtin: database schema version 42 is newer/);
      const check = ctx.get(CONTRACTS.host).sql.open(SHARED_FILE);
      try {
        assert.deepEqual(tableNames(check), ["kv"]);
        assert.equal(check.get("SELECT COUNT(*) AS count FROM kv").count, 1);
        assert.equal(check.get("PRAGMA user_version").user_version, 42);
      } finally {
        check.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});

test("module migration records below target run pending migrations and update the record", async () => {
  for (const scenario of [
    {
      module: storageSqliteModule,
      recordModule: STORAGE_MODULE_NAME,
      expectedTable: "kv",
      ensure: ensureStorageSchema,
      read: readStorageUserVersion,
    },
    {
      module: sessionBuiltinModule,
      recordModule: SESSION_MODULE_NAME,
      expectedTable: "session_messages",
      ensure: ensureSessionSchema,
      read: readSessionUserVersion,
    },
  ]) {
    await withTempDir(async (dir) => {
      const raw = openRaw(dir);
      raw.exec(`CREATE TABLE ${SCHEMA_MIGRATIONS_TABLE} (module TEXT PRIMARY KEY, version INTEGER NOT NULL)`);
      raw.run(`INSERT INTO ${SCHEMA_MIGRATIONS_TABLE}(module, version) VALUES (?, ?)`, [scenario.recordModule, 0]);
      raw.close();

      const host = createNodeHost({ dataDir: dir });
      const db = host.sql.open(SHARED_FILE);
      try {
        scenario.ensure(db);
        assert.equal(scenario.read(db), 1);
        assert.ok(tableNames(db).includes(scenario.expectedTable));
        assert.deepEqual(migrationRows(db), [{ module: scenario.recordModule, version: 1 }]);
      } finally {
        db.close();
      }
    });
  }
});

test("partial legacy session tables are completed without losing existing rows", async () => {
  await withTempDir(async (dir) => {
    const raw = openRaw(dir);
    raw.exec(`CREATE TABLE sessions (
      scope_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      reset_count INTEGER NOT NULL DEFAULT 0
    )`);
    raw.run("INSERT INTO sessions(scope_id, created_at, updated_at, reset_count) VALUES (?, ?, ?, 0)", [
      "partial",
      1,
      1,
    ]);
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    const ctx = startHost(dir);
    try {
      const fiber = ctx.plugin(sessionBuiltinModule, { file: SHARED_FILE });
      assert.equal(fiber.state, "ACTIVE");
      await ctx.get(CONTRACTS.session).append("partial", { role: "user", content: "after upgrade", at: 5 });
      assert.deepEqual(
        (await ctx.get(CONTRACTS.session).history("partial")).map((entry) => entry.content),
        ["after upgrade"],
      );
      const check = ctx.get(CONTRACTS.host).sql.open(SHARED_FILE);
      try {
        assert.ok(tableNames(check).includes("session_messages"));
        assert.deepEqual(migrationRows(check), [{ module: SESSION_MODULE_NAME, version: 1 }]);
      } finally {
        check.close();
      }
    } finally {
      await ctx.dispose();
    }
  });
});
