// SPDX-License-Identifier: MPL-2.0
/**
 * In-memory `session@1` double aligned with session-builtin window/limit/reset
 * semantics: per-scope serial writes, atomic batch validation, resetCount rows,
 * deterministic ids and closed-service rejection. Pure memory (no SQLite).
 */
import type { SessionAppendInput, SessionEntry, SessionHistoryOptions, SessionService, SessionStats } from "@roost/sdk";

export interface MemorySessionOptions {
  window?: { maxMessages?: number; maxChars?: number };
  now?: () => number;
}

interface ScopeState { entries: SessionEntry[]; resetCount: number }
interface WindowOptions { maxMessages?: number; maxChars?: number; includeSystem?: boolean }
interface RecentInput { normal: readonly SessionEntry[]; maxMessages: number; maxChars: number }

const ROLES: ReadonlySet<string> = new Set(["system", "user", "assistant", "tool"]);

function ensureScopeId(scopeId: string): void {
  if (typeof scopeId !== "string" || scopeId.length === 0) throw new Error("memory-session: scopeId must be a non-empty string");
}

function ensureItem(item: SessionAppendInput): void {
  if (!item || typeof item !== "object") throw new Error("memory-session: append input must be an object");
  if (!ROLES.has(item.role)) throw new Error(`memory-session: invalid role "${String(item.role)}"`);
  if (typeof item.content !== "string") throw new Error("memory-session: content must be a string");
}

function normalizeNumberBudget(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value <= 0) return 0;
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}
function normalizeBudget(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (typeof value !== "number") return 0;
  return normalizeNumberBudget(value);
}

function mergeBudget(input: { configured?: number; requested?: number }): number | undefined {
  if (input.configured === undefined) return input.requested;
  if (input.requested === undefined) return input.configured;
  return Math.min(input.configured, input.requested);
}

function limitSliceCount(limit: number): number | undefined {
  if (Number.isNaN(limit) || limit <= 0) return 0;
  if (!Number.isFinite(limit)) return undefined;
  return Math.max(0, Math.floor(limit));
}

function applyLimit(input: { entries: readonly SessionEntry[]; limit?: number }): SessionEntry[] {
  const limit = input.limit;
  if (limit === undefined) return [...input.entries];
  if (typeof limit !== "number") return [];
  const count = limitSliceCount(limit);
  if (count === undefined) return [...input.entries];
  if (count === 0) return [];
  return input.entries.slice(Math.max(0, input.entries.length - count));
}

function selectRecent(input: RecentInput): SessionEntry[] {
  const kept: SessionEntry[] = [];
  let usedChars = 0;
  for (let index = input.normal.length - 1; index >= 0; index -= 1) {
    const entry = input.normal[index]!;
    if (kept.length >= input.maxMessages) break;
    if (kept.length > 0 && usedChars + entry.content.length > input.maxChars) break;
    kept.push(entry);
    usedChars += entry.content.length;
  }
  return kept.reverse();
}

function trimHistory(input: { entries: readonly SessionEntry[]; options: WindowOptions }): SessionEntry[] {
  const includeSystem = input.options.includeSystem !== false;
  const system: SessionEntry[] = [];
  const normal: SessionEntry[] = [];
  for (const entry of input.entries) {
    if (entry.role !== "system") normal.push(entry);
    else if (includeSystem) system.push(entry);
  }
  const maxMessages = normalizeBudget(input.options.maxMessages), maxChars = normalizeBudget(input.options.maxChars);
  if (maxMessages === 0 || maxChars === 0) return system;
  return [...system, ...selectRecent({ normal, maxMessages, maxChars })];
}

function entryTimeRange(entries: readonly SessionEntry[]): { firstAt: number | null; lastAt: number | null } {
  if (entries.length === 0) return { firstAt: null, lastAt: null };
  let firstAt = entries[0]!.at, lastAt = firstAt;
  for (const e of entries) { if (e.at < firstAt) firstAt = e.at; if (e.at > lastAt) lastAt = e.at; }
  return { firstAt, lastAt };
}

function compareUtf8Bytes(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i += 1) { if (a[i] !== b[i]) return a[i]! - b[i]!; }
  return a.length - b.length;
}

function buildEntry(input: { scopeId: string; seq: number; item: SessionAppendInput; at: number; id: string }): SessionEntry {
  const { item } = input;
  const entry: SessionEntry = { id: input.id, scopeId: input.scopeId, seq: input.seq, role: item.role, content: item.content, at: input.at };
  if (item.segments !== undefined) entry.segments = structuredClone(item.segments);
  if (item.origin !== undefined) entry.origin = structuredClone(item.origin);
  if (item.meta !== undefined) entry.meta = structuredClone(item.meta);
  return entry;
}

export function createMemorySessionService(options: MemorySessionOptions = {}): SessionService {
  const window = options.window ?? {}, now = options.now ?? (() => 0);
  const states = new Map<string, ScopeState>(), queues = new Map<string, Promise<void>>();
  let closed = false;
  let idCounter = 0;

  const ensureOpen = (): void => {
    if (closed) throw new Error("memory-session: service is closed");
  };
  const afterPending = async (scopeId: string): Promise<void> => {
    ensureOpen();
    const pending = queues.get(scopeId);
    if (pending) await pending;
    ensureOpen();
  };
  const enqueue = <T>(scopeId: string, task: () => T): Promise<T> => {
    const run = (queues.get(scopeId) ?? Promise.resolve()).then(task, task);
    const tail = run.then(() => undefined, () => undefined);
    queues.set(scopeId, tail);
    void tail.then(() => {
      if (queues.get(scopeId) === tail) queues.delete(scopeId);
    });
    return run;
  };

  const appendNow = (scopeId: string, inputs: SessionAppendInput[]): SessionEntry[] => {
    ensureOpen();
    for (const item of inputs) ensureItem(item);
    const prev = states.get(scopeId);
    const prevEntries = prev?.entries ?? [];
    let seq = prevEntries.at(-1)?.seq ?? 0;
    const created: SessionEntry[] = [];
    for (const item of inputs) {
      seq += 1;
      const at = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : now();
      created.push(buildEntry({ scopeId, seq, item, at, id: `mem-${++idCounter}` }));
    }
    states.set(scopeId, { entries: [...prevEntries, ...created], resetCount: prev?.resetCount ?? 0 });
    return created.map((entry) => structuredClone(entry));
  };

  const readWindow = (scopeId: string, opts: SessionHistoryOptions): SessionEntry[] => {
    const limited = applyLimit({ entries: states.get(scopeId)?.entries ?? [], limit: opts.limit });
    const maxMessages = mergeBudget({ configured: window.maxMessages, requested: opts.maxMessages });
    const maxChars = mergeBudget({ configured: window.maxChars, requested: opts.maxChars });
    return trimHistory({ entries: limited, options: { maxMessages, maxChars, includeSystem: opts.includeSystem } }).map((e) => structuredClone(e));
  };

  const encoder = new TextEncoder();
  const readStats = (scopeId: string): SessionStats => {
    const state = states.get(scopeId);
    const entries = state?.entries ?? [];
    return { scopeId, count: entries.length, ...entryTimeRange(entries), resetCount: state?.resetCount ?? 0 };
  };
  const sortedScopeKeys = (): string[] =>
    [...states.keys()].map((key) => ({ key, bytes: encoder.encode(key) }))
      .sort((x, y) => compareUtf8Bytes(x.bytes, y.bytes)).map((entry) => entry.key);

  return {
    async append(scopeId, input) {
      ensureOpen();
      ensureScopeId(scopeId);
      const inputs = Array.isArray(input) ? input : [input];
      if (inputs.length === 0) return [];
      return enqueue(scopeId, () => appendNow(scopeId, inputs));
    },
    async history(scopeId, historyOptions: SessionHistoryOptions = {}) {
      ensureScopeId(scopeId);
      await afterPending(scopeId);
      return readWindow(scopeId, historyOptions);
    },
    async reset(scopeId) {
      ensureOpen();
      ensureScopeId(scopeId);
      await enqueue(scopeId, () => {
        ensureOpen();
        const prev = states.get(scopeId);
        states.set(scopeId, { entries: [], resetCount: (prev?.resetCount ?? 0) + 1 });
      });
    },
    async scopes() {
      ensureOpen();
      await Promise.all([...queues.values()]);
      ensureOpen();
      return sortedScopeKeys();
    },
    async stats(scopeId) {
      ensureScopeId(scopeId);
      await afterPending(scopeId);
      return readStats(scopeId);
    },
    async close() {
      closed = true;
    },
  };
}
