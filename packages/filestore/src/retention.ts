// SPDX-License-Identifier: MPL-2.0
/**
 * Pure retention/quota planner for `sweep` (ADR-0006 §4, R-010 §6).
 * Hard invariant: an asset with `usageCount > 0` is NEVER in the output.
 */
import type { KindRetention } from "@roost/sdk";
import type { SweepCandidateRow } from "./db.js";
export interface PlannedSweep { selected: SweepCandidateRow[]; removedFiles: number; removedAssets: number; freedBytes: number }
interface VictimInput { rows: readonly SweepCandidateRow[]; policy: KindRetention; totals: { count: number; bytes: number }; now: number; out: Map<string, SweepCandidateRow> }
const isQuotaExceeded = (policy: KindRetention, count: number, bytes: number): boolean =>
  (policy.maxEntries > 0 && count > policy.maxEntries) || (policy.maxBytes > 0 && bytes > policy.maxBytes);
const byAgeAsc = (a: SweepCandidateRow, b: SweepCandidateRow): number =>
  a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const isAgeOrQuarantineVictim = (row: SweepCandidateRow, policy: KindRetention, now: number): boolean =>
  row.quarantined || (policy.ttlMs > 0 && now - row.createdAt >= policy.ttlMs);
function markImmediateVictims(input: VictimInput): SweepCandidateRow[] {
  const remaining: SweepCandidateRow[] = [];
  for (const row of input.rows) {
    if (isAgeOrQuarantineVictim(row, input.policy, input.now)) input.out.set(row.id, row);
    else remaining.push(row);
  }
  return remaining;
}
function evictForQuota(remaining: readonly SweepCandidateRow[], input: VictimInput): void {
  const removed = input.rows.filter((row) => input.out.has(row.id));
  const removedCount = removed.length;
  const removedBytes = removed.reduce((sum, row) => sum + row.size, 0);
  const budget = { count: Math.max(0, input.totals.count - removedCount), bytes: Math.max(0, input.totals.bytes - removedBytes) };
  for (const row of [...remaining].sort(byAgeAsc)) {
    if (!isQuotaExceeded(input.policy, budget.count, budget.bytes)) return;
    input.out.set(row.id, row);
    budget.count -= 1;
    budget.bytes -= row.size;
  }
}
function collectRemovedShaSizes(selected: readonly SweepCandidateRow[], shaRefCounts: ReadonlyMap<string, number>): { count: number; bytes: number } {
  const remaining = new Map<string, number>();
  for (const row of selected) remaining.set(row.sha256, (remaining.get(row.sha256) ?? shaRefCounts.get(row.sha256) ?? 0) - 1);
  const seen = new Set<string>();
  let count = 0, bytes = 0;
  for (const row of selected) {
    if (remaining.get(row.sha256) !== 0 || seen.has(row.sha256)) continue;
    seen.add(row.sha256);
    count += 1;
    bytes += row.size;
  }
  return { count, bytes };
}
/** Computes exact sweep plan from unreferenced candidates and per-kind totals. */
export function planSweep(input: {
  candidates: readonly SweepCandidateRow[]; kindTotals: Record<string, { count: number; bytes: number }>;
  shaRefCounts: ReadonlyMap<string, number>; policyFor: (kind: string) => KindRetention; now: number;
}): PlannedSweep {
  const selectedMap = new Map<string, SweepCandidateRow>();
  const kinds = [...new Set(input.candidates.map((row) => row.kind))];
  for (const kind of kinds) {
    const inputKind: VictimInput = {
      rows: input.candidates.filter((row) => row.kind === kind), policy: input.policyFor(kind),
      totals: input.kindTotals[kind] ?? { count: 0, bytes: 0 }, now: input.now, out: selectedMap,
    };
    evictForQuota(markImmediateVictims(inputKind), inputKind);
  }
  const selected = [...selectedMap.values()].sort(byAgeAsc);
  const files = collectRemovedShaSizes(selected, input.shaRefCounts);
  return { selected, removedFiles: files.count, removedAssets: selected.length, freedBytes: files.bytes };
}
