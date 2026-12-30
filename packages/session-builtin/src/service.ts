// SPDX-License-Identifier: MPL-2.0
/**
 * SQLite-backed session@1 service: per-scope histories with serialized
 * appends, atomic resets, tolerant JSON decoding and windowed history reads.
 */
import type {
  HostApi,
  HostDatabase,
  SessionAppendInput,
  SessionEntry,
  SessionHistoryOptions,
  SessionOrigin,
  SessionRole,
  SessionService,
  SessionStats,
} from "@roost/sdk";
import { trimWindow } from "./trim.js";

export interface SessionServiceOptions {
  window?: { maxMessages?: number; maxChars?: number };
}

interface MessageRow {
  id: string;
  scope_id: string;
  seq: number;
  role: string;
  content: string;
  segments: string | null;
  origin: string | null;
  meta: string | null;
  at: number;
}

const ROLES: ReadonlySet<string> = new Set<SessionRole>(["system", "user", "assistant", "tool"]);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(operation: string, error: unknown): never {
  const message = messageOf(error);
  if (message.startsWith("session-builtin:")) throw new Error(message);
  throw new Error(`session-builtin: ${operation} failed: ${message}`);
}

function validateScopeId(scopeId: string): void {
  if (typeof scopeId !== "string") throw new Error("session-builtin: scopeId must be a non-empty string");
  if (scopeId.length === 0) throw new Error("session-builtin: scopeId must be a non-empty string");
}

function parseJsonField<T>(text: string | null): T | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed === null ? undefined : (parsed as T);
  } catch {
    return undefined;
  }
}

function assignJsonFields(entry: SessionEntry, row: MessageRow): void {
  const segments = parseJsonField<unknown[]>(row.segments);
  if (segments !== undefined) entry.segments = segments;
  const origin = parseJsonField<SessionOrigin>(row.origin);
  if (origin !== undefined) entry.origin = origin;
  const meta = parseJsonField<Record<string, unknown>>(row.meta);
  if (meta !== undefined) entry.meta = meta;
}

function mapRow(row: MessageRow): SessionEntry {
  const entry: SessionEntry = {
    id: row.id,
    scopeId: row.scope_id,
    seq: row.seq,
    role: row.role as SessionRole,
    content: row.content,
    at: row.at,
  };
  assignJsonFields(entry, row);
  return entry;
}

function mergeBudget(configured: number | undefined, requested: number | undefined): number | undefined {
  if (configured === undefined) return requested;
  if (requested === undefined) return configured;
  return Math.min(configured, requested);
}

function applyLimit(entries: SessionEntry[], limit: number | undefined): SessionEntry[] {
  if (limit === undefined) return entries;
  if (typeof limit !== "number") return [];
  if (Number.isNaN(limit)) return [];
  if (limit <= 0) return [];
  if (!Number.isFinite(limit)) return entries;
  const count = Math.floor(limit);
  return entries.slice(Math.max(0, entries.length - count));
}

function validateAppendInput(item: SessionAppendInput): void {
  if (!item || typeof item !== "object") throw new Error("session-builtin: append input must be an object");
  if (!ROLES.has(item.role)) throw new Error(`session-builtin: invalid role "${String(item.role)}"`);
  if (typeof item.content !== "string") throw new Error("session-builtin: content must be a string");
}

function serializeOptional(value: unknown): string | null {
  if (value === undefined) return null;
  return JSON.stringify(value);
}

function resolveAt(host: HostApi, at: number | undefined): number {
  if (typeof at !== "number") return host.now();
  if (!Number.isFinite(at)) return host.now();
  return at;
}

function buildEntry(host: HostApi, scopeId: string, seq: number, item: SessionAppendInput): SessionEntry {
  const entry: SessionEntry = {
    id: host.uuid(),
    scopeId,
    seq,
    role: item.role,
    content: item.content,
    at: resolveAt(host, item.at),
  };
  if (item.segments !== undefined) entry.segments = item.segments;
  if (item.origin !== undefined) entry.origin = item.origin;
  if (item.meta !== undefined) entry.meta = item.meta;
  return entry;
}

function insertEntry(db: HostDatabase, entry: SessionEntry, item: SessionAppendInput): void {
  db.run(
    "INSERT INTO session_messages(id, scope_id, seq, role, content, segments, origin, meta, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      entry.id,
      entry.scopeId,
      entry.seq,
      entry.role,
      entry.content,
      serializeOptional(item.segments),
      serializeOptional(item.origin),
      serializeOptional(item.meta),
      entry.at,
    ],
  );
}

function ensureSessionRow(db: HostDatabase, scopeId: string, now: number): void {
  const session = db.get<{ created_at?: number }>("SELECT created_at FROM sessions WHERE scope_id = ?", [scopeId]);
  if (session) return;
  db.run("INSERT INTO sessions(scope_id, created_at, updated_at, reset_count) VALUES (?, ?, ?, 0)", [
    scopeId,
    now,
    now,
  ]);
}

function nextSeq(db: HostDatabase, scopeId: string): number {
  const maxRow = db.get<{ maxSeq?: number }>(
    "SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM session_messages WHERE scope_id = ?",
    [scopeId],
  );
  if (typeof maxRow?.maxSeq !== "number") return 0;
  return maxRow.maxSeq;
}

function loadHistory(
  db: HostDatabase,
  scopeId: string,
  historyOptions: SessionHistoryOptions,
  window: SessionServiceOptions["window"],
): SessionEntry[] {
  const rows = db.all<MessageRow>(
    "SELECT id, scope_id, seq, role, content, segments, origin, meta, at FROM session_messages WHERE scope_id = ? ORDER BY seq ASC",
    [scopeId],
  );
  const entries = applyLimit(rows.map(mapRow), historyOptions.limit);
  const maxMessages = mergeBudget(window?.maxMessages, historyOptions.maxMessages);
  const maxChars = mergeBudget(window?.maxChars, historyOptions.maxChars);
  return trimWindow(entries, { maxMessages, maxChars, includeSystem: historyOptions.includeSystem });
}

function emptyStats(scopeId: string): SessionStats {
  return { scopeId, count: 0, firstAt: null, lastAt: null, resetCount: 0 };
}

function nullableAt(value: number | null | undefined, count: number): number | null {
  if (count <= 0) return null;
  if (typeof value !== "number") return null;
  return value;
}

function loadStats(db: HostDatabase, scopeId: string): SessionStats {
  const session = db.get<{ reset_count?: number }>("SELECT reset_count FROM sessions WHERE scope_id = ?", [scopeId]);
  if (!session) return emptyStats(scopeId);
  const aggregate = db.get<{ count?: number; firstAt?: number | null; lastAt?: number | null }>(
    "SELECT COUNT(*) AS count, MIN(at) AS firstAt, MAX(at) AS lastAt FROM session_messages WHERE scope_id = ?",
    [scopeId],
  );
  const count = Number(aggregate?.count ?? 0);
  return {
    scopeId,
    count,
    firstAt: nullableAt(aggregate?.firstAt, count),
    lastAt: nullableAt(aggregate?.lastAt, count),
    resetCount: Number(session.reset_count ?? 0),
  };
}

function runReset(db: HostDatabase, scopeId: string, now: number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.run("DELETE FROM session_messages WHERE scope_id = ?", [scopeId]);
    db.run(
      "INSERT INTO sessions(scope_id, created_at, updated_at, reset_count) VALUES (?, ?, ?, 1) ON CONFLICT(scope_id) DO UPDATE SET reset_count = sessions.reset_count + 1, updated_at = excluded.updated_at",
      [scopeId, now, now],
    );
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* keep the original reset error */
    }
    throw error;
  }
}

export function createSessionService(
  host: HostApi,
  db: HostDatabase,
  options: SessionServiceOptions = {},
): SessionService {
  let closed = false;
  const queues = new Map<string, Promise<void>>();

  const ensureOpen = (): void => {
    if (closed) throw new Error("session-builtin: service is closed");
  };

  const enqueue = <T>(job: { scopeId: string; task: () => T }): Promise<T> => {
    const previous = queues.get(job.scopeId) ?? Promise.resolve();
    const run = previous.then(job.task, job.task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(job.scopeId, tail);
    void tail.then(() => {
      if (queues.get(job.scopeId) === tail) queues.delete(job.scopeId);
    });
    return run;
  };

  const appendNow = (scopeId: string, inputs: SessionAppendInput[]): SessionEntry[] => {
    if (closed) throw new Error("session-builtin: service is closed");
    const now = host.now();
    let begun = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      begun = true;
      ensureSessionRow(db, scopeId, now);
      let seq = nextSeq(db, scopeId);
      const created: SessionEntry[] = [];
      for (const item of inputs) {
        validateAppendInput(item);
        seq += 1;
        const entry = buildEntry(host, scopeId, seq, item);
        insertEntry(db, entry, item);
        created.push(entry);
      }
      const last = created[created.length - 1]!;
      db.run("UPDATE sessions SET updated_at = ? WHERE scope_id = ?", [last.at, scopeId]);
      db.exec("COMMIT");
      return created;
    } catch (error) {
      if (begun) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* keep the original append error */
        }
      }
      throw fail("append", error);
    }
  };

  return {
    async append(scopeId, input) {
      ensureOpen();
      validateScopeId(scopeId);
      const inputs = Array.isArray(input) ? input : [input];
      if (inputs.length === 0) return [];
      return enqueue({ scopeId, task: () => appendNow(scopeId, inputs) });
    },
    async history(scopeId, historyOptions: SessionHistoryOptions = {}) {
      ensureOpen();
      validateScopeId(scopeId);
      const pending = queues.get(scopeId);
      if (pending) await pending;
      ensureOpen();
      try {
        return loadHistory(db, scopeId, historyOptions, options.window);
      } catch (error) {
        return fail("history", error);
      }
    },
    async reset(scopeId) {
      ensureOpen();
      validateScopeId(scopeId);
      await enqueue({
        scopeId,
        task: () => {
          if (closed) throw new Error("session-builtin: service is closed");
          try {
            runReset(db, scopeId, host.now());
          } catch (error) {
            fail("reset", error);
          }
        },
      });
    },
    async scopes() {
      ensureOpen();
      await Promise.all([...queues.values()]);
      ensureOpen();
      try {
        const rows = db.all<{ scope_id: string }>("SELECT scope_id FROM sessions ORDER BY scope_id ASC");
        return rows.map((row) => row.scope_id);
      } catch (error) {
        return fail("scopes", error);
      }
    },
    async stats(scopeId) {
      ensureOpen();
      validateScopeId(scopeId);
      const pending = queues.get(scopeId);
      if (pending) await pending;
      ensureOpen();
      try {
        return loadStats(db, scopeId);
      } catch (error) {
        return fail("stats", error);
      }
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
