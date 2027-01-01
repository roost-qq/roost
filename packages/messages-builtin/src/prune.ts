// SPDX-License-Identifier: MPL-2.0
/**
 * Retention and quota pruning for the message archive. Oldest rows (by
 * `created_at`, then `seq`) are evicted first; every removal keeps the FTS
 * index and attachment metadata in sync in the same transaction. While FTS5
 * is unavailable, deletions flag the index dirty for later reconciliation.
 */
import type { HostDatabase } from "@roost/sdk";
import type { ResolvedMessagesSettings } from "./config.js";
import { markFtsDirty, MESSAGES_FTS_TABLE } from "./schema.js";
import type { MessagesSweepResult } from "./types.js";
const DAY_MS = 86_400_000;
const DELETE_CHUNK = 400;
export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}
export function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}
export interface PruneRow {
  seq: number;
  id: string;
  content_bytes: number;
  created_at: number;
}
export interface PrunePlan {
  removed: PruneRow[];
  expiredByAge: number;
  trimmedByEntries: number;
  trimmedByBytes: number;
  freedBytes: number;
}
interface PlanState {
  removed: PruneRow[];
  removedSeqs: Set<number>;
  expiredByAge: number;
  trimmedByEntries: number;
  trimmedByBytes: number;
}
export interface SweepInput {
  db: HostDatabase;
  settings: ResolvedMessagesSettings;
  now: number;
  ftsAvailable: boolean;
  dryRun: boolean;
}
function markRemoved(state: PlanState, row: PruneRow): void {
  if (state.removedSeqs.has(row.seq)) return;
  state.removedSeqs.add(row.seq);
  state.removed.push(row);
}
function expireByAge(rows: readonly PruneRow[], retentionDays: number, now: number, state: PlanState): void {
  if (retentionDays <= 0) return;
  const cutoff = now - retentionDays * DAY_MS;
  for (const row of rows) {
    if (row.created_at >= cutoff) continue;
    markRemoved(state, row);
    state.expiredByAge += 1;
  }
}
function trimByEntries(rows: readonly PruneRow[], maxEntries: number, state: PlanState): void {
  if (maxEntries <= 0) return;
  const kept = rows.filter((row) => !state.removedSeqs.has(row.seq));
  const excess = kept.length - maxEntries;
  if (excess <= 0) return;
  for (const row of kept.slice(0, excess)) {
    markRemoved(state, row);
    state.trimmedByEntries += 1;
  }
}
function trimByBytes(rows: readonly PruneRow[], maxBytes: number, state: PlanState): void {
  if (maxBytes <= 0) return;
  const kept = rows.filter((row) => !state.removedSeqs.has(row.seq));
  let total = kept.reduce((sum, row) => sum + row.content_bytes, 0);
  for (const row of kept) {
    if (total <= maxBytes) break;
    markRemoved(state, row);
    state.trimmedByBytes += 1;
    total -= row.content_bytes;
  }
}
export function planSweep(
  rows: readonly PruneRow[],
  policy: { retentionDays: number; maxEntries: number; maxBytes: number },
  now: number,
): PrunePlan {
  const state: PlanState = { removed: [], removedSeqs: new Set<number>(), expiredByAge: 0, trimmedByEntries: 0, trimmedByBytes: 0 };
  expireByAge(rows, policy.retentionDays, now, state);
  trimByEntries(rows, policy.maxEntries, state);
  trimByBytes(rows, policy.maxBytes, state);
  const freedBytes = state.removed.reduce((sum, row) => sum + row.content_bytes, 0);
  return { removed: state.removed, expiredByAge: state.expiredByAge, trimmedByEntries: state.trimmedByEntries, trimmedByBytes: state.trimmedByBytes, freedBytes };
}
function countAttachments(db: HostDatabase, rows: readonly PruneRow[]): number {
  let total = 0;
  for (const part of chunked(rows, DELETE_CHUNK)) {
    const ids = part.map((row) => row.id);
    const result = db.get<{ count?: number }>(
      `SELECT COUNT(*) AS count FROM message_attachments WHERE message_id IN (${placeholders(ids.length)})`,
      ids,
    );
    total += Number(result?.count ?? 0);
  }
  return total;
}
function deleteChunk(db: HostDatabase, part: readonly PruneRow[], ftsAvailable: boolean): number {
  const seqs = part.map((row) => row.seq);
  const ids = part.map((row) => row.id);
  if (ftsAvailable) db.run(`DELETE FROM ${MESSAGES_FTS_TABLE} WHERE rowid IN (${placeholders(seqs.length)})`, seqs);
  db.run(`DELETE FROM message_attachments WHERE message_id IN (${placeholders(ids.length)})`, ids);
  return db.run(`DELETE FROM messages WHERE seq IN (${placeholders(seqs.length)})`, seqs).changes;
}
export function deleteRows(
  db: HostDatabase,
  rows: readonly PruneRow[],
  ftsAvailable: boolean,
): { deletedMessages: number; deletedAttachments: number } {
  if (rows.length === 0) return { deletedMessages: 0, deletedAttachments: 0 };
  if (!ftsAvailable) markFtsDirty(db);
  const deletedAttachments = countAttachments(db, rows);
  let deletedMessages = 0;
  for (const part of chunked(rows, DELETE_CHUNK)) deletedMessages += deleteChunk(db, part, ftsAvailable);
  return { deletedMessages, deletedAttachments };
}
function selectAllRows(db: HostDatabase): PruneRow[] {
  return db.all<PruneRow>("SELECT seq, id, content_bytes, created_at FROM messages ORDER BY created_at ASC, seq ASC");
}
export function sweepArchive(input: SweepInput): MessagesSweepResult {
  const rows = selectAllRows(input.db);
  const plan = planSweep(rows, input.settings, input.now);
  const removedAttachments = input.dryRun
    ? countAttachments(input.db, plan.removed)
    : deleteRows(input.db, plan.removed, input.ftsAvailable).deletedAttachments;
  return Object.freeze({
    dryRun: input.dryRun,
    removedMessages: plan.removed.length,
    removedAttachments,
    freedBytes: plan.freedBytes,
    expiredByAge: plan.expiredByAge,
    trimmedByEntries: plan.trimmedByEntries,
    trimmedByBytes: plan.trimmedByBytes,
  });
}
interface RemoveCounts {
  removedMessages: number;
  removedAttachments: number;
}
interface IncrementalContext { db: HostDatabase; settings: ResolvedMessagesSettings; now: number; ftsAvailable: boolean; counts: RemoveCounts; }
function removeRows(ctx: IncrementalContext, rows: readonly PruneRow[]): void {
  if (rows.length === 0) return;
  const result = deleteRows(ctx.db, rows, ctx.ftsAvailable);
  ctx.counts.removedMessages += result.deletedMessages;
  ctx.counts.removedAttachments += result.deletedAttachments;
}
function enforceAgeIncremental(ctx: IncrementalContext): void {
  if (ctx.settings.retentionDays <= 0) return;
  const cutoff = ctx.now - ctx.settings.retentionDays * DAY_MS;
  const expired = ctx.db.all<PruneRow>(
    "SELECT seq, id, content_bytes, created_at FROM messages WHERE created_at < ? ORDER BY created_at ASC, seq ASC",
    [cutoff],
  );
  removeRows(ctx, expired);
}
function enforceEntriesIncremental(ctx: IncrementalContext): void {
  if (ctx.settings.maxEntries <= 0) return;
  const count = Number(ctx.db.get<{ count?: number }>("SELECT COUNT(*) AS count FROM messages")?.count ?? 0);
  if (count <= ctx.settings.maxEntries) return;
  const oldest = ctx.db.all<PruneRow>(
    "SELECT seq, id, content_bytes, created_at FROM messages ORDER BY created_at ASC, seq ASC LIMIT ?",
    [count - ctx.settings.maxEntries],
  );
  removeRows(ctx, oldest);
}
function enforceBytesIncremental(ctx: IncrementalContext): void {
  if (ctx.settings.maxBytes <= 0) return;
  let total = Number(ctx.db.get<{ total?: number }>("SELECT COALESCE(SUM(content_bytes), 0) AS total FROM messages")?.total ?? 0);
  if (total <= ctx.settings.maxBytes) return;
  const toRemove: PruneRow[] = [];
  for (const row of selectAllRows(ctx.db)) {
    if (total <= ctx.settings.maxBytes) break;
    toRemove.push(row);
    total -= row.content_bytes;
  }
  removeRows(ctx, toRemove);
}
/** Incremental age/entry/byte enforcement called inside the append transaction. */
export function enforceIncremental(
  db: HostDatabase,
  settings: ResolvedMessagesSettings,
  now: number,
  ftsAvailable: boolean,
): { removedMessages: number; removedAttachments: number } {
  const ctx: IncrementalContext = { db, settings, now, ftsAvailable, counts: { removedMessages: 0, removedAttachments: 0 } };
  enforceAgeIncremental(ctx);
  enforceEntriesIncremental(ctx);
  enforceBytesIncremental(ctx);
  return ctx.counts;
}
