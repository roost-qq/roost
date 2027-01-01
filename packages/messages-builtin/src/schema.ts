// SPDX-License-Identifier: MPL-2.0
/**
 * Schema versioning and FTS index setup for messages-builtin. Versions are
 * recorded per module in `roost_schema_migrations(module, version)` so the
 * module can share one SQLite file with storage-sqlite and session-builtin;
 * migrations run inside `BEGIN IMMEDIATE`, newer versions are refused without
 * touching the file, and the original database is preserved on corruption.
 */
import type { HostDatabase } from "@roost/sdk";
import { normalizeForFts } from "./query.js";
import { MESSAGES_MODULE_NAME, MESSAGES_SCHEMA_VERSION } from "./types.js";
export { MESSAGES_MODULE_NAME, MESSAGES_SCHEMA_VERSION } from "./types.js";
export const SCHEMA_MIGRATIONS_TABLE = "roost_schema_migrations";
export const MESSAGES_FTS_TABLE = "messages_fts";
export const MESSAGES_META_TABLE = "messages_meta";
export interface MessagesMigration {
  version: number;
  sql: string;
}
export const MESSAGES_MIGRATIONS: readonly MessagesMigration[] = [
  {
    version: 1,
    sql: `CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE, external_id TEXT, platform TEXT NOT NULL,
      bot_id TEXT NOT NULL, scope_id TEXT NOT NULL, channel_type TEXT NOT NULL,
      sender_id TEXT NOT NULL, sender_role TEXT, reply_to TEXT, thread_id TEXT, meta TEXT,
      direction TEXT NOT NULL CHECK(direction IN ('in', 'out')),
      content TEXT NOT NULL, content_bytes INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, archived_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_scope_created ON messages(scope_id, created_at, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
    CREATE INDEX IF NOT EXISTS idx_messages_direction ON messages(direction);
    CREATE INDEX IF NOT EXISTS idx_messages_platform_bot ON messages(platform, bot_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedupe
      ON messages(platform, bot_id, scope_id, external_id, direction)
      WHERE external_id IS NOT NULL AND external_id <> '';
    CREATE TABLE IF NOT EXISTS message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      file_ref TEXT, kind TEXT NOT NULL, filename TEXT, content_type TEXT,
      size INTEGER, width INTEGER, height INTEGER, meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_message_attachments_message ON message_attachments(message_id);`,
  },
];
function tableExists(db: HostDatabase, name: string): boolean {
  const row = db.get<{ name?: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  return row !== undefined;
}
function readGlobalUserVersion(db: HostDatabase): number {
  const row = db.get<{ user_version?: number }>("PRAGMA user_version");
  return typeof row?.user_version === "number" ? row.user_version : 0;
}
function readModuleVersion(db: HostDatabase): number | undefined {
  const row = db.get<{ version?: number }>(
    `SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE module = ?`,
    [MESSAGES_MODULE_NAME],
  );
  return typeof row?.version === "number" ? row.version : undefined;
}
function writeModuleVersion(db: HostDatabase, version: number): void {
  db.run(
    `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE}(module, version) VALUES (?, ?)
     ON CONFLICT(module) DO UPDATE SET version = excluded.version`,
    [MESSAGES_MODULE_NAME, version],
  );
}
function newerVersionError(version: number, targetVersion: number): Error {
  return new Error(
    `messages-builtin: database schema version ${version} is newer than supported version ${targetVersion}; refusing to open and preserving the original file`,
  );
}
function rollbackQuietly(db: HostDatabase): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    /* keep the original migration error */
  }
}
function resolveCurrentVersion(db: HostDatabase, globalVersion: number, targetVersion: number): number {
  const recorded = tableExists(db, SCHEMA_MIGRATIONS_TABLE) ? readModuleVersion(db) : undefined;
  if (recorded !== undefined) {
    if (recorded > targetVersion) throw newerVersionError(recorded, targetVersion);
    return recorded;
  }
  if (globalVersion > targetVersion) throw newerVersionError(globalVersion, targetVersion);
  return 0;
}
function runMigrations(db: HostDatabase, fromVersion: number, targetVersion: number): void {
  for (const migration of MESSAGES_MIGRATIONS) {
    if (migration.version > fromVersion && migration.version <= targetVersion) db.exec(migration.sql);
  }
}
export function ensureMessagesSchema(db: HostDatabase, targetVersion = MESSAGES_SCHEMA_VERSION): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const globalVersion = readGlobalUserVersion(db);
    const current = resolveCurrentVersion(db, globalVersion, targetVersion);
    if (!tableExists(db, SCHEMA_MIGRATIONS_TABLE)) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (module TEXT PRIMARY KEY, version INTEGER NOT NULL)`);
    }
    if (current < targetVersion) runMigrations(db, current, targetVersion);
    // Idempotent DDL, not a version bump: sibling modules sharing this file
    // fail closed when global `user_version` exceeds their supported version.
    createMessagesMeta(db);
    writeModuleVersion(db, targetVersion);
    if (globalVersion < targetVersion) db.exec(`PRAGMA user_version = ${targetVersion}`);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}
/**
 * Create the FTS5 index if absent, reconcile it with the main table, and
 * backfill missing rows. Reconciliation removes orphan FTS rows (rowids with
 * no matching `messages.seq`, left by deletions made while FTS5 was
 * unavailable and flagged dirty in `messages_meta`) in bounded batches, then
 * clears the dirty flag, in one transaction. On failure the index is dropped
 * (service degrades to LIKE) and the dirty flag is kept for retry.
 */
export function setupMessagesFts(db: HostDatabase): boolean {
  try {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${MESSAGES_FTS_TABLE}
       USING fts5(search_text, raw_content UNINDEXED, sender_id UNINDEXED, tokenize = 'unicode61')`,
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      if (tableExists(db, "messages")) deleteOrphanFtsRows(db);
      const rows = db.all<{ seq: number; content: string; sender_id: string }>(
        `SELECT m.seq AS seq, m.content AS content, m.sender_id AS sender_id
         FROM messages m
         WHERE NOT EXISTS (SELECT 1 FROM ${MESSAGES_FTS_TABLE} f WHERE f.rowid = m.seq)
         ORDER BY m.seq ASC`,
      );
      for (const row of rows) {
        db.run(
          `INSERT INTO ${MESSAGES_FTS_TABLE}(rowid, search_text, raw_content, sender_id) VALUES (?, ?, ?, ?)`,
          [row.seq, normalizeForFts(row.content), row.content, row.sender_id],
        );
      }
      clearFtsDirty(db);
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
    return true;
  } catch {
    try {
      db.exec(`DROP TABLE IF EXISTS ${MESSAGES_FTS_TABLE}`);
    } catch {
      /* best-effort cleanup before degrading to LIKE */
    }
    return false;
  }
}
const FTS_DIRTY_KEY = "fts_dirty";
const FTS_REBUILD_BATCH = 400;
function createMessagesMeta(db: HostDatabase): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${MESSAGES_META_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
}
/** Flag the FTS index as stale after deletions made while FTS5 was unavailable. */
export function markFtsDirty(db: HostDatabase): void {
  createMessagesMeta(db);
  db.run(
    `INSERT INTO ${MESSAGES_META_TABLE}(key, value) VALUES (?, '1')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [FTS_DIRTY_KEY],
  );
}
function clearFtsDirty(db: HostDatabase): void {
  if (tableExists(db, MESSAGES_META_TABLE)) db.run(`DELETE FROM ${MESSAGES_META_TABLE} WHERE key = ?`, [FTS_DIRTY_KEY]);
}
/** Delete orphan FTS rows in bounded batches; returns the number removed. */
function deleteOrphanFtsRows(db: HostDatabase): number {
  let removed = 0;
  for (;;) {
    const changes = db.run(
      `DELETE FROM ${MESSAGES_FTS_TABLE} WHERE rowid IN (
         SELECT f.rowid FROM ${MESSAGES_FTS_TABLE} f LEFT JOIN messages m ON m.seq = f.rowid
         WHERE m.seq IS NULL LIMIT ${FTS_REBUILD_BATCH})`,
    ).changes;
    removed += changes;
    if (changes < FTS_REBUILD_BATCH) return removed;
  }
}
