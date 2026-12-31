// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/session-builtin — `session@1` module backed by Host SQLite.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import { CONTRACTS, type HostApi, type HostDatabase } from "@roost/sdk";
import { ensureSessionSchema, SESSION_SCHEMA_VERSION } from "./schema.js";
import { createSessionService } from "./service.js";

export { SESSION_SCHEMA_VERSION } from "./schema.js";
export { decodeScopeId, resolveScopeId } from "./scope.js";
export type { DecodedScopeId } from "@roost/sdk";
export { trimWindow, type TrimWindowOptions } from "./trim.js";
export type {
  ChatRef,
  ScopePolicy,
  SessionAppendInput,
  SessionEntry,
  SessionHistoryOptions,
  SessionOrigin,
  SessionRole,
  SessionService,
  SessionStats,
} from "@roost/sdk";

export interface SessionBuiltinConfig {
  file?: string;
  window?: { maxMessages?: number; maxChars?: number };
  busyTimeoutMs?: number;
}

const CORRUPTION_PATTERN = /not a database|corrupt|malformed/i;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeBusyTimeout(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number") throw new Error("session-builtin: busyTimeoutMs must be a non-negative integer");
  if (!Number.isInteger(value)) throw new Error("session-builtin: busyTimeoutMs must be a non-negative integer");
  if (value < 0) throw new Error("session-builtin: busyTimeoutMs must be a non-negative integer");
  return value;
}

function wrapOpenError(file: string, error: unknown): Error {
  const message = messageOf(error);
  if (message.startsWith("session-builtin:")) return error instanceof Error ? error : new Error(message);
  if (CORRUPTION_PATTERN.test(message)) {
    return new Error(
      `session-builtin: database "${file}" is corrupt or unreadable (${message}); the original file was preserved, restore from backup or remove it manually`,
    );
  }
  return new Error(`session-builtin: failed to open database "${file}": ${message}`);
}

export const sessionBuiltinModule: ModuleDefinition<SessionBuiltinConfig> = {
  name: "session-builtin",
  inject: [CONTRACTS.host],
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    const host = ctx.get<HostApi>(CONTRACTS.host);
    if (!host) throw new Error(`session-builtin: missing ${CONTRACTS.host} service`);
    const file = config.file ?? "sessions.db";
    let db: HostDatabase | undefined;
    try {
      db = host.sql.open(file);
      const busyTimeoutMs = normalizeBusyTimeout(config.busyTimeoutMs);
      if (busyTimeoutMs !== undefined) db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      ensureSessionSchema(db);
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* best-effort close while reporting the open failure */
      }
      throw wrapOpenError(file, error);
    }
    const service = createSessionService(host, db, { window: config.window });
    const removeService = ctx.provide(CONTRACTS.session, service);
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
