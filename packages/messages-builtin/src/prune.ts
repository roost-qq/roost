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
const USAGE_REF_KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const USAGE_REF_ID_RE = /^(?:[^\u0000-\u001f\u007f-\u009f]){1,256}$/;
/** One releaseable usage coordinate harvested from deleted attachment rows (062). */
export interface ReleasedAttachmentRef { ref: string; refKind: string; refId: string }
export type ReleaseUsageRefs = (refs: readonly ReleasedAttachmentRef[]) => void;
interface UsageSourceRow { file_ref: string | null; meta: string | null; external_id: string | null }
export function chunked<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}
export function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}
export interface PruneRow { seq: number; id: string; content_bytes: number; created_at: number }
export interface PrunePlan { removed: PruneRow[]; expiredByAge: number; trimmedByEntries: number; trimmedByBytes: number; freedBytes: number }
interface PlanState { removed: PruneRow[]; removedSeqs: Set<number>; expiredByAge: number; trimmedByEntries: number; trimmedByBytes: number }
export interface SweepInput {
  db: HostDatabase; settings: ResolvedMessagesSettings; now: number;
  ftsAvailable: boolean; dryRun: boolean; releaseRefs?: ReleaseUsageRefs;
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
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStringMatch = (value: unknown, re: RegExp): value is string => typeof value === "string" && re.test(value);
function usageFromMetaRecord(meta: string): { refKind: string; refId: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(meta);
    if (!isPlainRecord(parsed)) return undefined;
    const usage = parsed.usage;
    if (!isPlainRecord(usage)) return undefined;
    if (!isStringMatch(usage.refKind, USAGE_REF_KIND_RE)) return undefined;
    if (!isStringMatch(usage.refId, USAGE_REF_ID_RE)) return undefined;
    return { refKind: usage.refKind, refId: usage.refId };
  } catch { return undefined; }
}
function usageFromMeta(meta: string | null, externalId: string | null): { refKind: string; refId: string } | undefined {
  if (meta !== null && meta.length > 0) {
    const fromMeta = usageFromMetaRecord(meta);
    if (fromMeta !== undefined) return fromMeta;
  }
  if (isStringMatch(externalId, USAGE_REF_ID_RE)) return { refKind: "message", refId: externalId };
  return undefined;
}
/** Harvest releaseable FileRef coordinates from the attachment rows about to be deleted. */
export function collectUsageRefs(db: HostDatabase, rows: readonly PruneRow[]): ReleasedAttachmentRef[] {
  const out: ReleasedAttachmentRef[] = [];
  for (const part of chunked(rows, DELETE_CHUNK)) {
    const ids = part.map((row) => row.id);
    const found = db.all<UsageSourceRow>(
      `SELECT a.file_ref, a.meta, m.external_id FROM message_attachments a JOIN messages m ON m.id = a.message_id
       WHERE a.message_id IN (${placeholders(ids.length)})`,
      ids,
    );
    for (const row of found) {
      if (row.file_ref === null) continue;
      const usage = usageFromMeta(row.meta, row.external_id);
      if (usage !== undefined) out.push({ ref: row.file_ref, ...usage });
    }
  }
  return out;
}
function deleteChunk(db: HostDatabase, part: readonly PruneRow[], ftsAvailable: boolean): number {
  const seqs = part.map((row) => row.seq);
  const ids = part.map((row) => row.id);
  if (ftsAvailable) db.run(`DELETE FROM ${MESSAGES_FTS_TABLE} WHERE rowid IN (${placeholders(seqs.length)})`, seqs);
  db.run(`DELETE FROM message_attachments WHERE message_id IN (${placeholders(ids.length)})`, ids);
  return db.run(`DELETE FROM messages WHERE seq IN (${placeholders(seqs.length)})`, seqs).changes;
}
export function deleteRows(db: HostDatabase, rows: readonly PruneRow[], ftsAvailable: boolean, releaseRefs?: ReleaseUsageRefs): { deletedMessages: number; deletedAttachments: number } {
  if (rows.length === 0) return { deletedMessages: 0, deletedAttachments: 0 };
  if (!ftsAvailable) markFtsDirty(db);
  const usageRefs = releaseRefs !== undefined ? collectUsageRefs(db, rows) : [];
  const deletedAttachments = countAttachments(db, rows);
  let deletedMessages = 0;
  for (const part of chunked(rows, DELETE_CHUNK)) deletedMessages += deleteChunk(db, part, ftsAvailable);
  if (releaseRefs !== undefined && usageRefs.length > 0) releaseRefs(usageRefs);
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
    : deleteRows(input.db, plan.removed, input.ftsAvailable, input.releaseRefs).deletedAttachments;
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
interface IncrementalContext { db: HostDatabase; settings: ResolvedMessagesSettings; now: number; ftsAvailable: boolean; counts: RemoveCounts; releaseRefs?: ReleaseUsageRefs }
function removeRows(ctx: IncrementalContext, rows: readonly PruneRow[]): void {
  if (rows.length === 0) return;
  const result = deleteRows(ctx.db, rows, ctx.ftsAvailable, ctx.releaseRefs);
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
export interface IncrementalInput {
  db: HostDatabase;
  settings: ResolvedMessagesSettings;
  now: number;
  ftsAvailable: boolean;
  releaseRefs?: ReleaseUsageRefs;
}
export function enforceIncremental(input: IncrementalInput): { removedMessages: number; removedAttachments: number } {
  const ctx: IncrementalContext = { ...input, counts: { removedMessages: 0, removedAttachments: 0 } };
  enforceAgeIncremental(ctx);
  enforceEntriesIncremental(ctx);
  enforceBytesIncremental(ctx);
  return ctx.counts;
}
