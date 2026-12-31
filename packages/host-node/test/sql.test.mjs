// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { createNodeHost, createNodeHostRuntime, hostNodeModule } from "../src/index.ts";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-host-sql-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("host.sql supports CRUD, parameter binding and transactions", () => {
  withTempDir((dir) => {
    const host = createNodeHost({ dataDir: dir });
    const db = host.sql.open("crud.db");
    try {
      db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER NOT NULL)");
      const inserted = db.run("INSERT INTO items (name, qty) VALUES (?, ?)", ["apple", 3]);
      assert.equal(inserted.changes, 1);
      assert.equal(Number(inserted.lastInsertRowid), 1);
      db.run("INSERT INTO items (name, qty) VALUES (?, ?)", ["pear", 5]);
      assert.deepEqual(db.get("SELECT name, qty FROM items WHERE id = ?", [2]), { name: "pear", qty: 5 });
      assert.equal(db.all("SELECT name FROM items ORDER BY id ASC").length, 2);
      assert.equal(db.get("SELECT name FROM items WHERE id = ?", [999]), undefined);

      db.exec("BEGIN");
      db.run("INSERT INTO items (name, qty) VALUES (?, ?)", ["rolled-back", 1]);
      db.exec("ROLLBACK");
      assert.equal(db.get("SELECT COUNT(*) AS count FROM items").count, 2);

      db.exec("BEGIN IMMEDIATE");
      db.run("UPDATE items SET qty = ? WHERE name = ?", [9, "apple"]);
      db.exec("COMMIT");
      assert.equal(db.get("SELECT qty FROM items WHERE name = ?", ["apple"]).qty, 9);
      assert.equal(db.get("PRAGMA journal_mode").journal_mode, "wal");
      assert.equal(db.get("PRAGMA foreign_keys").foreign_keys, 1);
    } finally {
      db.close();
    }
  });
});

test("host.sql confines database paths to dataDir and creates parent directories", () => {
  withTempDir((dir) => {
    const host = createNodeHost({ dataDir: dir });
    assert.throws(() => host.sql.open("../escape.db"), /host: path escapes data directory/);
    assert.throws(() => host.sql.open(join(tmpdir(), "outside-roost.db")), /host: path escapes data directory/);
    const db = host.sql.open("nested/deeper/data.db");
    try {
      db.exec("CREATE TABLE t (v TEXT)");
      db.run("INSERT INTO t (v) VALUES (?)", ["ok"]);
      assert.equal(db.get("SELECT v FROM t").v, "ok");
    } finally {
      db.close();
    }
    assert.throws(() => host.sql.open("   "), /non-empty string/);
  });
});

test("host.sql persists data across reopen and close is idempotent", () => {
  withTempDir((dir) => {
    const host = createNodeHost({ dataDir: dir });
    const first = host.sql.open("persist.db");
    first.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)");
    first.run("INSERT INTO notes (id, body) VALUES (?, ?)", ["n1", "hello"]);
    first.close();
    assert.equal(first.closed, true);
    first.close();
    assert.throws(() => first.exec("SELECT 1"), /database is closed/);
    assert.throws(() => first.run("SELECT 1"), /database is closed/);
    assert.throws(() => first.get("SELECT 1"), /database is closed/);
    assert.throws(() => first.all("SELECT 1"), /database is closed/);

    const second = host.sql.open("persist.db");
    try {
      assert.deepEqual(second.get("SELECT body FROM notes WHERE id = ?", ["n1"]), { body: "hello" });
    } finally {
      second.close();
    }
  });
});

test("host.sql errors use a stable prefix without leaking bound parameters or long SQL", () => {
  withTempDir((dir) => {
    const host = createNodeHost({ dataDir: dir });
    const db = host.sql.open("errors.db");
    try {
      const secret = "super-secret-token-value";
      assert.throws(
        () => db.run("INSERT INTO missing_table (v) VALUES (?)", [secret]),
        (error) => {
          assert.match(error.message, /^host-node sql: run failed/);
          assert.equal(error.message.includes(secret), false);
          return true;
        },
      );
      const longSql = `SELECT ${"a".repeat(400)}`;
      assert.throws(
        () => db.all(longSql),
        (error) => {
          assert.match(error.message, /^host-node sql: all failed/);
          assert.ok(error.message.length < 400);
          assert.match(error.message, /\.\.\./);
          return true;
        },
      );
    } finally {
      db.close();
    }
  });
});

test("hostNodeModule provides host@1 and closes opened databases on dispose", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-host-module-"));
  try {
    const ctx = createContext();
    const fiber = ctx.plugin(hostNodeModule, { dataDir: dir });
    assert.equal(fiber.state, "ACTIVE");
    const host = ctx.get(CONTRACTS.host);
    assert.equal(typeof host.sql.open, "function");
    const db = host.sql.open("module.db");
    db.exec("CREATE TABLE t (v INTEGER)");
    db.run("INSERT INTO t (v) VALUES (?)", [1]);
    assert.equal(db.closed, false);

    const secondFiber = ctx.plugin(hostNodeModule, { dataDir: dir });
    assert.equal(secondFiber.state, "ACTIVE");

    await ctx.dispose();
    assert.equal(db.closed, true);
    assert.throws(() => db.get("SELECT v FROM t"), /database is closed/);
    assert.equal(ctx.get(CONTRACTS.host), undefined);
    assert.equal(fiber.state, "DISPOSED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hostNodeModule disposer is idempotent and rejects invalid busy timeout", () => {
  withTempDir((dir) => {
    const host = createNodeHost({ dataDir: dir, busyTimeoutMs: 100 });
    const db = host.sql.open("busy.db");
    try {
      assert.equal(db.get("PRAGMA busy_timeout").timeout, 100);
    } finally {
      db.close();
    }
    assert.throws(() => createNodeHost({ dataDir: dir, busyTimeoutMs: -1 }), /busyTimeoutMs must be a non-negative integer/);
    const ctx = createContext();
    const disposer = hostNodeModule.apply(ctx, { dataDir: dir });
    assert.equal(typeof disposer, "function");
    disposer();
    disposer();
    assert.equal(ctx.get(CONTRACTS.host), undefined);
  });
});

test("resolveDataPath allows dot-prefixed names inside dataDir while still blocking escapes", () => {
  withTempDir((dir) => {
    const host = createNodeHost({ dataDir: dir });
    const db = host.sql.open("..notes.db");
    try {
      db.exec("CREATE TABLE t (v INTEGER)");
      db.run("INSERT INTO t (v) VALUES (?)", [1]);
      assert.equal(db.get("SELECT v FROM t").v, 1);
    } finally {
      db.close();
    }
    assert.throws(() => host.sql.open("../..notes.db"), /path escapes data directory/);
  });
});

test("runtime closeAll closes all direct host.sql connections and is idempotent", () => {
  withTempDir((dir) => {
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const first = runtime.host.sql.open("one.db");
    const second = runtime.host.sql.open("two.db");
    first.exec("CREATE TABLE t (v INTEGER)");
    first.run("INSERT INTO t (v) VALUES (?)", [1]);
    second.exec("CREATE TABLE t (v INTEGER)");
    assert.equal(first.closed, false);
    assert.equal(second.closed, false);

    runtime.closeAll();
    assert.equal(first.closed, true);
    assert.equal(second.closed, true);
    assert.throws(() => first.get("SELECT v FROM t"), /database is closed/);
    assert.throws(() => second.run("INSERT INTO t (v) VALUES (?)", [2]), /database is closed/);
    assert.doesNotThrow(() => runtime.closeAll());

    const third = runtime.host.sql.open("three.db");
    third.exec("CREATE TABLE t (v INTEGER)");
    runtime.closeAll();
    assert.equal(third.closed, true);
    assert.throws(() => third.all("SELECT * FROM t"), /database is closed/);
    assert.doesNotThrow(() => runtime.closeAll());
  });
});

test("host.sql wraps exec/get/open failures and keeps closing remaining databases", () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, "dir-as-db"));
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const db = runtime.host.sql.open("wrapped-errors.db");
    try {
      assert.throws(() => db.exec("NOT VALID SQL"), /^Error: host-node sql: exec failed/);
      assert.throws(() => db.get("SELECT * FROM missing_table"), /^Error: host-node sql: get failed/);
    } finally {
      db.close();
    }
    assert.throws(() => runtime.host.sql.open("dir-as-db"), /host-node sql: open failed for "dir-as-db"/);
    const victim = runtime.host.sql.open("victim.db");
    const originalClose = victim.close.bind(victim);
    victim.close = () => {
      throw new Error("close boom");
    };
    assert.doesNotThrow(() => runtime.closeAll());
    assert.doesNotThrow(() => runtime.closeAll());
    originalClose();
  });
});
