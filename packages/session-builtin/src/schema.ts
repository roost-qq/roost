// SPDX-License-Identifier: MPL-2.0
/**
 * Schema versioning for session-builtin: `PRAGMA user_version` plus an ordered
 * migration array. Newer databases are refused and left untouched.
 */
import type { HostDatabase } from "@roost/sdk";

export const SESSION_SCHEMA_VERSION = 1;

export interface SessionMigration {
  version: number;
  sql: string;
}

export const SESSION_MIGRATIONS: readonly SessionMigration[] = [
  {
    version: 1,
    sql: `CREATE TABLE IF NOT EXISTS sessions (
      scope_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      reset_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS session_messages (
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
    CREATE INDEX IF NOT EXISTS idx_session_messages_scope_seq ON session_messages(scope_id, seq);`,
  },
];

export function readSessionUserVersion(db: HostDatabase): number {
  const row = db.get<{ user_version?: number }>("PRAGMA user_version");
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

function newerVersionError(version: number, targetVersion: number): Error {
  return new Error(
    `session-builtin: database schema version ${version} is newer than supported version ${targetVersion}; refusing to open and preserving the original file`,
  );
}

function runSessionMigrations(db: HostDatabase, fromVersion: number, targetVersion: number): void {
  for (const migration of SESSION_MIGRATIONS) {
    if (migration.version > fromVersion && migration.version <= targetVersion) {
      db.exec(migration.sql);
    }
  }
  db.exec(`PRAGMA user_version = ${targetVersion}`);
}

function rollbackQuietly(db: HostDatabase): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    /* keep the original migration error */
  }
}

function applySessionMigrations(db: HostDatabase, fromVersion: number, targetVersion: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = Math.max(fromVersion, readSessionUserVersion(db));
    if (current > targetVersion) throw newerVersionError(current, targetVersion);
    if (current < targetVersion) runSessionMigrations(db, current, targetVersion);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

export function ensureSessionSchema(db: HostDatabase, targetVersion = SESSION_SCHEMA_VERSION): void {
  const version = readSessionUserVersion(db);
  if (version > targetVersion) throw newerVersionError(version, targetVersion);
  if (version === targetVersion) return;
  applySessionMigrations(db, version, targetVersion);
}
