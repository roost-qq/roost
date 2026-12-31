// SPDX-License-Identifier: MPL-2.0
/**
 * Schema versioning for session-builtin. Each module records its own version in
 * `roost_schema_migrations(module, version)` so sharing one SQLite file with
 * other modules never lets one module skip another's migrations. Migration
 * checks and writes run inside one `BEGIN IMMEDIATE` transaction; newer
 * versions are refused without modifying the database.
 */
import type { HostDatabase } from "@roost/sdk";

export const SESSION_SCHEMA_VERSION = 1;
export const SESSION_MODULE_NAME = "session-builtin";
export const SCHEMA_MIGRATIONS_TABLE = "roost_schema_migrations";

const LEGACY_TABLES = ["sessions", "session_messages"] as const;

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

function tableExists(db: HostDatabase, name: string): boolean {
  const row = db.get<{ name?: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  return row !== undefined;
}

function readModuleVersion(db: HostDatabase): number | undefined {
  const row = db.get<{ version?: number }>(
    `SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE module = ?`,
    [SESSION_MODULE_NAME],
  );
  return typeof row?.version === "number" ? row.version : undefined;
}

function writeModuleVersion(db: HostDatabase, targetVersion: number): void {
  db.run(
    `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE}(module, version) VALUES (?, ?) ON CONFLICT(module) DO UPDATE SET version = excluded.version`,
    [SESSION_MODULE_NAME, targetVersion],
  );
}

function readRecordedVersion(db: HostDatabase): number | undefined {
  if (!tableExists(db, SCHEMA_MIGRATIONS_TABLE)) return undefined;
  return readModuleVersion(db);
}

function legacyVersion(db: HostDatabase, globalVersion: number): number {
  if (globalVersion < 1) return 0;
  return LEGACY_TABLES.every((table) => tableExists(db, table)) ? globalVersion : 0;
}

function resolveCurrentVersion(db: HostDatabase, globalVersion: number, targetVersion: number): {
  recorded: number | undefined;
  current: number;
} {
  const recorded = readRecordedVersion(db);
  if (recorded !== undefined) {
    if (recorded > targetVersion) throw newerVersionError(recorded, targetVersion);
    return { recorded, current: recorded };
  }
  if (globalVersion > targetVersion) throw newerVersionError(globalVersion, targetVersion);
  return { recorded: undefined, current: legacyVersion(db, globalVersion) };
}

function runSessionMigrations(db: HostDatabase, fromVersion: number, targetVersion: number): void {
  for (const migration of SESSION_MIGRATIONS) {
    if (migration.version > fromVersion && migration.version <= targetVersion) {
      db.exec(migration.sql);
    }
  }
}

function rollbackQuietly(db: HostDatabase): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    /* keep the original migration error */
  }
}

function applySessionMigrations(db: HostDatabase, targetVersion: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const globalVersion = readSessionUserVersion(db);
    const { recorded, current } = resolveCurrentVersion(db, globalVersion, targetVersion);
    if (!tableExists(db, SCHEMA_MIGRATIONS_TABLE)) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (module TEXT PRIMARY KEY, version INTEGER NOT NULL)`);
    }
    if (current < targetVersion) runSessionMigrations(db, current, targetVersion);
    if (recorded !== targetVersion) writeModuleVersion(db, targetVersion);
    if (globalVersion < targetVersion) db.exec(`PRAGMA user_version = ${targetVersion}`);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

export function ensureSessionSchema(db: HostDatabase, targetVersion = SESSION_SCHEMA_VERSION): void {
  applySessionMigrations(db, targetVersion);
}
