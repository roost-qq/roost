// SPDX-License-Identifier: MPL-2.0
/**
 * Schema versioning for storage-sqlite: `PRAGMA user_version` plus an ordered
 * migration array. Newer databases are refused and left untouched.
 */
import type { HostDatabase } from "@roost/sdk";

export const STORAGE_SCHEMA_VERSION = 1;

export interface StorageMigration {
  version: number;
  sql: string;
}

export const STORAGE_MIGRATIONS: readonly StorageMigration[] = [
  {
    version: 1,
    sql: `CREATE TABLE IF NOT EXISTS kv (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );`,
  },
];

export function readStorageUserVersion(db: HostDatabase): number {
  const row = db.get<{ user_version?: number }>("PRAGMA user_version");
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

function newerVersionError(version: number, targetVersion: number): Error {
  return new Error(
    `storage-sqlite: database schema version ${version} is newer than supported version ${targetVersion}; refusing to open and preserving the original file`,
  );
}

function runStorageMigrations(db: HostDatabase, fromVersion: number, targetVersion: number): void {
  for (const migration of STORAGE_MIGRATIONS) {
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

function applyStorageMigrations(db: HostDatabase, fromVersion: number, targetVersion: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = Math.max(fromVersion, readStorageUserVersion(db));
    if (current > targetVersion) throw newerVersionError(current, targetVersion);
    if (current < targetVersion) runStorageMigrations(db, current, targetVersion);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

export function ensureStorageSchema(db: HostDatabase, targetVersion = STORAGE_SCHEMA_VERSION): void {
  const version = readStorageUserVersion(db);
  if (version > targetVersion) throw newerVersionError(version, targetVersion);
  if (version === targetVersion) return;
  applyStorageMigrations(db, version, targetVersion);
}
