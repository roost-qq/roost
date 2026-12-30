// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/storage-sqlite — `storage.kv@1` module backed by Host SQLite.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import { CONTRACTS, type HostApi, type HostDatabase, type StorageKvConfig } from "@roost/sdk";
import { createKvService } from "./kv.js";
import { ensureStorageSchema, STORAGE_SCHEMA_VERSION } from "./schema.js";

export { STORAGE_SCHEMA_VERSION } from "./schema.js";
export type StorageSqliteConfig = StorageKvConfig;

const CORRUPTION_PATTERN = /not a database|corrupt|malformed/i;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeBusyTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number") throw new Error("storage-sqlite: busyTimeoutMs must be a non-negative integer");
  if (!Number.isInteger(value)) throw new Error("storage-sqlite: busyTimeoutMs must be a non-negative integer");
  if (value < 0) throw new Error("storage-sqlite: busyTimeoutMs must be a non-negative integer");
  return value;
}

function wrapOpenError(file: string, error: unknown): Error {
  const message = messageOf(error);
  if (message.startsWith("storage-sqlite:")) return error instanceof Error ? error : new Error(message);
  if (CORRUPTION_PATTERN.test(message)) {
    return new Error(
      `storage-sqlite: database "${file}" is corrupt or unreadable (${message}); the original file was preserved, restore from backup or remove it manually`,
    );
  }
  return new Error(`storage-sqlite: failed to open database "${file}": ${message}`);
}

export const storageSqliteModule: ModuleDefinition<StorageSqliteConfig> = {
  name: "storage-sqlite",
  inject: [CONTRACTS.host],
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    const host = ctx.get<HostApi>(CONTRACTS.host);
    if (!host) throw new Error(`storage-sqlite: missing ${CONTRACTS.host} service`);
    const file = config.file ?? "storage.db";
    let db: HostDatabase | undefined;
    try {
      db = host.sql.open(file);
      const busyTimeoutMs = normalizeBusyTimeout(config.busyTimeoutMs);
      if (busyTimeoutMs !== undefined) db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      ensureStorageSchema(db);
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* best-effort close while reporting the open failure */
      }
      throw wrapOpenError(file, error);
    }
    const service = createKvService(host, db);
    const removeService = ctx.provide(CONTRACTS.storageKv, service);
    let disposed = false;
    return async () => {
      if (disposed) return;
      disposed = true;
      try {
        await service.close();
      } finally {
        removeService();
      }
    };
  },
};
