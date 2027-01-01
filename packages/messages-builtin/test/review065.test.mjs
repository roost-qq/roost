// SPDX-License-Identifier: MPL-2.0
/**
 * Negative tests for review findings #59-14 (caller-supplied archivedAt must
 * not drive retention) and #59-15 (no FTS index residue after deletions made
 * while FTS5 was unavailable). FTS assertions query `messages_fts` directly.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createNodeHostRuntime } from "@roost/host-node";
import {
  MESSAGES_SCHEMA_VERSION,
  createMessagesService,
  ensureMessagesSchema,
  resolveMessagesSettings,
  setupMessagesFts,
} from "../src/index.ts";
import { appendInput, expectRejects, openRaw, openServiceDirect, withTempDir } from "./helpers.mjs";

const DAY = 86_400_000;
const QUOTA_OFF = { maxEntries: 0, maxBytes: 0 };

function dirtyValue(db) {
  const table = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_meta'");
  if (!table) return undefined;
  return db.get("SELECT value FROM messages_meta WHERE key = 'fts_dirty'")?.value;
}

function ftsResidue(db, token) {
  return db.get("SELECT COUNT(*) AS count FROM messages_fts WHERE raw_content LIKE ?", [`%${token}%`]).count;
}

function liveFtsCount(db) {
  return db.get("SELECT COUNT(*) AS count FROM messages_fts").count;
}

test("review 14: future caller archivedAt cannot evict current records in other scopes", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, { retentionDays: 90, ...QUOTA_OFF });
    try {
      const now = Date.now();
      await service.append(appendInput({ scopeId: "scope-a", externalId: "a-now", content: "keeper alpha" }));
      await service.append(
        appendInput({ scopeId: "scope-b", externalId: "b-future", content: "future entry", archivedAt: now + 100 * DAY }),
      );
      const stats = await service.stats();
      assert.equal(stats.count, 2);
      assert.equal((await service.list({ scopeId: "scope-a" })).length, 1);
      assert.equal((await service.search({ scopeId: "scope-a", query: "keeper alpha" })).length, 1);
      assert.equal((await service.search({ allScopes: true, query: "future entry" })).length, 1);
    } finally {
      await cleanup();
    }
  });
});

test("review 14: far-future and negative archivedAt values are clamped to the trusted clock", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, QUOTA_OFF);
    try {
      const before = Date.now();
      const future = await service.append(
        appendInput({ externalId: "f1", archivedAt: before + 100 * DAY, content: "x" }),
      );
      const negative = await service.append(appendInput({ externalId: "f2", archivedAt: -5000, content: "y" }));
      assert.ok(future.entry.archivedAt >= before && future.entry.archivedAt <= Date.now() + 1000);
      assert.ok(negative.entry.archivedAt >= before && negative.entry.archivedAt <= Date.now() + 1000);
    } finally {
      await cleanup();
    }
  });
});

test("review 14: archivedAt within the clock-skew window is preserved as provided", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, QUOTA_OFF);
    try {
      const skewed = Date.now() + 30_000;
      const result = await service.append(appendInput({ externalId: "s1", archivedAt: skewed, content: "x" }));
      assert.equal(result.entry.archivedAt, skewed);
    } finally {
      await cleanup();
    }
  });
});

test("review 14: archivedAt rejects NaN, Infinity, floats and non-numeric strings", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, QUOTA_OFF);
    try {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, "123"]) {
        await expectRejects(service.append(appendInput({ archivedAt: bad, content: "x" })), /archivedAt/);
      }
      assert.equal((await service.stats()).count, 0);
    } finally {
      await cleanup();
    }
  });
});

test("review 14: backdated archivedAt ages only its own entry, not the whole archive", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, { retentionDays: 90, ...QUOTA_OFF });
    try {
      const now = Date.now();
      await service.append(appendInput({ scopeId: "scope-a", externalId: "a1", content: "fresh keeper", createdAt: now - DAY }));
      await service.append(
        appendInput({ scopeId: "scope-b", externalId: "b1", content: "ancient entry", archivedAt: now - 365 * DAY }),
      );
      const stats = await service.stats();
      assert.equal(stats.count, 1);
      assert.equal((await service.list({ scopeId: "scope-a" })).length, 1);
    } finally {
      await cleanup();
    }
  });
});

test("review 14: retention follows the injected host clock, not entry timestamps", async () => {
  await withTempDir(async (dir) => {
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const db = runtime.host.sql.open("messages.db");
    let service;
    try {
      ensureMessagesSchema(db);
      assert.equal(setupMessagesFts(db), true);
      const fixedNow = Date.now();
      const host = { ...runtime.host, now: () => fixedNow };
      service = createMessagesService(host, db, resolveMessagesSettings({ retentionDays: 90, ...QUOTA_OFF }), { ftsAvailable: true });
      await service.append(appendInput({ externalId: "a1", content: "clock keeper", createdAt: fixedNow - DAY }));
      await service.append(appendInput({ externalId: "b1", content: "future entry", archivedAt: fixedNow + 100 * DAY }));
      assert.equal((await service.stats()).count, 2);
      await service.append(appendInput({ externalId: "c1", content: "expired entry", createdAt: fixedNow - 91 * DAY }));
      const stats = await service.stats();
      assert.equal(stats.count, 2);
      assert.equal((await service.list({ allScopes: true })).map((e) => e.externalId).sort().join(","), "a1,b1");
    } finally {
      if (service) await service.dispose().catch(() => undefined);
      runtime.closeAll();
    }
  });
});

test("review 15: degraded deleteScope leaves residue that recovery reconciliation removes", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    try {
      await first.service.append(appendInput({ scopeId: "scope-a", externalId: "a1", content: "residue secret alpha" }));
      await first.service.append(appendInput({ scopeId: "scope-b", externalId: "b1", content: "residue keep beta" }));
    } finally {
      await first.cleanup();
    }
    const degraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      const removed = await degraded.service.deleteScope("scope-a");
      assert.equal(removed.deletedMessages, 1);
      // alpha is deleted and beta ("residue keep beta") does not contain
      // "secret", so the degraded LIKE path must find nothing.
      assert.equal((await degraded.service.search({ allScopes: true, query: "residue secret" })).length, 0);
      assert.equal(ftsResidue(degraded.db, "residue secret alpha"), 1);
      assert.equal(dirtyValue(degraded.db), "1");
    } finally {
      await degraded.cleanup();
    }
    const recovered = openServiceDirect(dir);
    try {
      assert.equal(ftsResidue(recovered.db, "residue secret alpha"), 0);
      assert.equal(ftsResidue(recovered.db, "residue keep beta"), 1);
      assert.equal(dirtyValue(recovered.db), undefined);
      assert.equal((await recovered.service.search({ scopeId: "scope-b", query: "residue keep beta" })).length, 1);
      assert.equal((await recovered.service.search({ scopeId: "scope-a", query: "residue secret alpha" })).length, 0);
    } finally {
      await recovered.cleanup();
    }
  });
});

test("review 15: degraded deleteMessage residue is removed on recovery", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    let targetId;
    try {
      const keep = await first.service.append(appendInput({ externalId: "k1", content: "solo secret one" }));
      const gone = await first.service.append(appendInput({ externalId: "g1", content: "solo secret two" }));
      targetId = gone.entry.id;
      assert.ok(keep.entry.id);
    } finally {
      await first.cleanup();
    }
    const degraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      assert.equal(await degraded.service.deleteMessage(targetId), true);
      assert.equal(ftsResidue(degraded.db, "solo secret two"), 1);
    } finally {
      await degraded.cleanup();
    }
    const recovered = openServiceDirect(dir);
    try {
      assert.equal(ftsResidue(recovered.db, "solo secret two"), 0);
      assert.equal(ftsResidue(recovered.db, "solo secret one"), 1);
    } finally {
      await recovered.cleanup();
    }
  });
});

test("review 15: degraded retention pruning flags dirty and recovery cleans the index", async () => {
  await withTempDir(async (dir) => {
    const degraded = openServiceDirect(dir, { ftsAvailable: false }, { retentionDays: 1, ...QUOTA_OFF });
    try {
      await degraded.service.append(
        appendInput({ externalId: "old", content: "pruned secret old", createdAt: Date.now() - 3 * DAY }),
      );
      await degraded.service.append(appendInput({ externalId: "new", content: "pruned keep new" }));
      assert.equal((await degraded.service.stats()).count, 1);
      assert.equal(dirtyValue(degraded.db), "1");
    } finally {
      await degraded.cleanup();
    }
    const recovered = openServiceDirect(dir);
    try {
      assert.equal(ftsResidue(recovered.db, "pruned secret old"), 0);
      assert.equal(ftsResidue(recovered.db, "pruned keep new"), 1);
      assert.equal(dirtyValue(recovered.db), undefined);
    } finally {
      await recovered.cleanup();
    }
  });
});

test("review 15: dirty flag persists across degraded restarts until FTS recovery", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    try {
      await first.service.append(appendInput({ scopeId: "scope-a", externalId: "a1", content: "persist secret x" }));
    } finally {
      await first.cleanup();
    }
    const degraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      await degraded.service.deleteScope("scope-a");
      assert.equal(dirtyValue(degraded.db), "1");
    } finally {
      await degraded.cleanup();
    }
    const stillDegraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      assert.equal(dirtyValue(stillDegraded.db), "1");
      assert.equal(ftsResidue(stillDegraded.db, "persist secret x"), 1);
    } finally {
      await stillDegraded.cleanup();
    }
    const recovered = openServiceDirect(dir);
    try {
      assert.equal(dirtyValue(recovered.db), undefined);
      assert.equal(ftsResidue(recovered.db, "persist secret x"), 0);
      assert.equal(liveFtsCount(recovered.db), 0);
    } finally {
      await recovered.cleanup();
    }
  });
});

test("review 15: recovery reconciliation is idempotent and keeps live rows indexed", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    try {
      await first.service.append(appendInput({ externalId: "a1", content: "idem token one" }));
      await first.service.append(appendInput({ externalId: "a2", content: "idem token two" }));
    } finally {
      await first.cleanup();
    }
    const degraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      await degraded.service.deleteMessage((await degraded.service.list({ scopeId: "scope-a" }))[0].id);
    } finally {
      await degraded.cleanup();
    }
    for (let round = 0; round < 2; round += 1) {
      const recovered = openServiceDirect(dir);
      try {
        assert.equal((await recovered.service.stats()).count, 1);
        assert.equal(liveFtsCount(recovered.db), 1);
        assert.equal(dirtyValue(recovered.db), undefined);
        assert.equal((await recovered.service.search({ scopeId: "scope-a", query: "idem token" })).length, 1);
      } finally {
        await recovered.cleanup();
      }
    }
  });
});

test("review 15: legacy orphan FTS rows are reconciled even without a dirty flag", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    try {
      await first.service.append(appendInput({ externalId: "a1", content: "legacy live token" }));
    } finally {
      await first.cleanup();
    }
    const raw = openRaw(dir);
    try {
      raw.run("INSERT INTO messages_fts(rowid, search_text, raw_content, sender_id) VALUES (?, ?, ?, ?)", [
        424242,
        "orphan secret xyz",
        "orphan secret xyz",
        "u1",
      ]);
      raw.run("DELETE FROM messages_meta");
    } finally {
      raw.close();
    }
    const second = openServiceDirect(dir);
    try {
      assert.equal(ftsResidue(second.db, "orphan secret xyz"), 0);
      assert.equal(ftsResidue(second.db, "legacy live token"), 1);
      assert.equal(dirtyValue(second.db), undefined);
    } finally {
      await second.cleanup();
    }
  });
});

test("review 15: rows appended during degraded mode are backfilled after recovery", async () => {
  await withTempDir(async (dir) => {
    const degraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      await degraded.service.append(appendInput({ externalId: "d1", content: "backfill secret alpha" }));
      await degraded.service.append(appendInput({ externalId: "d2", content: "backfill secret beta" }));
    } finally {
      await degraded.cleanup();
    }
    const recovered = openServiceDirect(dir);
    try {
      assert.equal(liveFtsCount(recovered.db), 2);
      assert.equal((await recovered.service.search({ scopeId: "scope-a", query: "backfill secret alpha" })).length, 1);
      assert.equal((await recovered.service.search({ scopeId: "scope-a", query: "backfill secret beta" })).length, 1);
    } finally {
      await recovered.cleanup();
    }
  });
});

test("review 15: degraded LIKE search filters deleted messages", async () => {
  await withTempDir(async (dir) => {
    const degraded = openServiceDirect(dir, { ftsAvailable: false });
    try {
      const gone = await degraded.service.append(appendInput({ externalId: "g1", content: "degraded token gone" }));
      await degraded.service.append(appendInput({ externalId: "k1", content: "degraded token kept" }));
      assert.equal(await degraded.service.deleteMessage(gone.entry.id), true);
      assert.equal((await degraded.service.search({ scopeId: "scope-a", query: "degraded token" })).length, 1);
      assert.equal((await degraded.service.stats()).count, 1);
    } finally {
      await degraded.cleanup();
    }
  });
});

test("review 15: messages_meta is created idempotently without bumping the shared schema version", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    try {
      await first.service.append(appendInput({ externalId: "a1", content: "meta probe token" }));
      ensureMessagesSchema(first.db);
      assert.equal(dirtyValue(first.db), undefined);
    } finally {
      await first.cleanup();
    }
    const second = openServiceDirect(dir);
    try {
      ensureMessagesSchema(second.db);
      ensureMessagesSchema(second.db);
      assert.equal(second.db.get("SELECT version FROM roost_schema_migrations WHERE module = 'messages-builtin'").version, MESSAGES_SCHEMA_VERSION);
      assert.equal(second.db.get("PRAGMA user_version").user_version, 1);
      assert.equal((await second.service.stats()).count, 1);
    } finally {
      await second.cleanup();
    }
  });
});

test("review 15: reconciliation failure degrades to LIKE and keeps the dirty flag for retry", async () => {
  await withTempDir(async (dir) => {
    const runtime = createNodeHostRuntime({ dataDir: dir });
    const db = runtime.host.sql.open("messages.db");
    try {
      ensureMessagesSchema(db);
      db.run(
        `INSERT INTO messages(id, external_id, platform, bot_id, scope_id, channel_type, sender_id, direction, content, content_bytes, created_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["m1", "e1", "local", "bot", "scope-a", "private", "u1", "in", "retry secret token", 18, 1, 1],
      );
      assert.equal(setupMessagesFts(db), true);
      db.run("INSERT INTO messages_meta(key, value) VALUES ('fts_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
      const flaky = {
        exec: (sql) => db.exec(sql),
        run: (sql, params) => {
          if (sql.includes("DELETE FROM messages_fts")) throw new Error("simulated rebuild failure");
          return db.run(sql, params);
        },
        get: (sql, params) => db.get(sql, params),
        all: (sql, params) => db.all(sql, params),
      };
      assert.equal(setupMessagesFts(flaky), false);
      const ftsTable = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'");
      assert.equal(ftsTable, undefined);
      assert.equal(dirtyValue(db), "1");
      assert.equal(setupMessagesFts(db), true);
      assert.equal(dirtyValue(db), undefined);
      assert.equal(ftsResidue(db, "retry secret token"), 1);
    } finally {
      db.close();
      runtime.closeAll();
    }
  });
});

test("review 15: orphan reconciliation handles more rows than one bounded batch", async () => {
  await withTempDir(async (dir) => {
    const first = openServiceDirect(dir);
    try {
      for (let index = 0; index < 5; index += 1) {
        await first.service.append(appendInput({ externalId: `live-${index}`, content: `bounded live ${index}` }));
      }
    } finally {
      await first.cleanup();
    }
    const raw = openRaw(dir);
    try {
      for (let index = 0; index < 450; index += 1) {
        raw.run("INSERT INTO messages_fts(rowid, search_text, raw_content, sender_id) VALUES (?, ?, ?, ?)", [
          100_000 + index,
          `orphan batch ${index}`,
          `orphan batch ${index}`,
          "u1",
        ]);
      }
      raw.run("DELETE FROM messages_meta");
    } finally {
      raw.close();
    }
    const second = openServiceDirect(dir);
    try {
      assert.equal(ftsResidue(second.db, "orphan batch 0"), 0);
      assert.equal(ftsResidue(second.db, "orphan batch 449"), 0);
      assert.equal(liveFtsCount(second.db), 5);
      assert.equal((await second.service.search({ scopeId: "scope-a", query: "bounded live 3" })).length, 1);
    } finally {
      await second.cleanup();
    }
  });
});
