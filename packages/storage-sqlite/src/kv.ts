// SPDX-License-Identifier: MPL-2.0
/**
 * Namespace/key/value implementation of storage.kv@1 on a single Host SQLite
 * connection. Writes are atomic SQL statements and calls stay ordered because
 * every operation runs synchronously before its promise resolves.
 */
import type { HostApi, HostDatabase, StorageKvService } from "@roost/sdk";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(operation: string, error: unknown): never {
  const message = messageOf(error);
  if (message.startsWith("storage-sqlite:")) throw new Error(message);
  throw new Error(`storage-sqlite: ${operation} failed: ${message}`);
}

function validateNamespace(namespace: string): void {
  if (typeof namespace !== "string" || namespace.length === 0) {
    throw new Error("storage-sqlite: namespace must be a non-empty string");
  }
}

function validateKey(key: string): void {
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("storage-sqlite: key must be a non-empty string");
  }
}

interface KvCallContext {
  operation: string;
  namespace: string | undefined;
  key?: string;
}

export function createKvService(host: HostApi, db: HostDatabase): StorageKvService {
  let closed = false;
  const ensureOpen = (): void => {
    if (closed) throw new Error("storage-sqlite: service is closed");
  };
  const withContext = <T>(context: KvCallContext, action: () => T): T => {
    ensureOpen();
    if (context.namespace !== undefined) validateNamespace(context.namespace);
    if (context.key !== undefined) validateKey(context.key);
    try {
      return action();
    } catch (error) {
      return fail(context.operation, error);
    }
  };
  return {
    async get(namespace, key) {
      return withContext({ operation: "get", namespace, key }, () =>
        db.get<{ value: string }>("SELECT value FROM kv WHERE namespace = ? AND key = ?", [namespace, key])?.value,
      );
    },
    async set(namespace, key, value) {
      withContext({ operation: "set", namespace, key }, () => {
        if (typeof value !== "string") throw new Error("storage-sqlite: value must be a string");
        db.run(
          "INSERT INTO kv(namespace, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          [namespace, key, value, host.now()],
        );
      });
    },
    async delete(namespace, key) {
      return withContext({ operation: "delete", namespace, key }, () => {
        const result = db.run("DELETE FROM kv WHERE namespace = ? AND key = ?", [namespace, key]);
        return result.changes > 0;
      });
    },
    async list(namespace, prefix) {
      if (prefix !== undefined) {
        if (typeof prefix !== "string") throw new Error("storage-sqlite: prefix must be a string");
      }
      return withContext({ operation: "list", namespace }, () => {
        if (prefix === undefined) {
          const rows = db.all<{ key: string; value: string }>(
            "SELECT key, value FROM kv WHERE namespace = ? ORDER BY key ASC",
            [namespace],
          );
          return rows.map((row) => ({ key: row.key, value: row.value }));
        }
        const rows = db.all<{ key: string; value: string }>(
          "SELECT key, value FROM kv WHERE namespace = ? AND substr(key, 1, length(?)) = ? ORDER BY key ASC",
          [namespace, prefix, prefix],
        );
        return rows.map((row) => ({ key: row.key, value: row.value }));
      });
    },
    async clear(namespace) {
      withContext({ operation: "clear", namespace }, () => {
        if (namespace === undefined) db.run("DELETE FROM kv");
        else db.run("DELETE FROM kv WHERE namespace = ?", [namespace]);
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } catch (error) {
        fail("close", error);
      }
    },
  };
}
