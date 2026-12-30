// SPDX-License-Identifier: MPL-2.0
/**
 * Context window trimming rules for session histories.
 *
 * - System entries are kept at the head when includeSystem is true (default)
 *   and never consume maxMessages/maxChars budgets.
 * - Non-system entries are kept from the newest backwards until the message or
 *   character budget is reached; the newest non-system entry is always kept
 *   when both budgets are positive, even if it alone exceeds maxChars.
 * - A zero budget keeps no non-system entries. Output preserves seq order.
 */
import type { SessionEntry } from "@roost/sdk";

export interface TrimWindowOptions {
  maxMessages?: number;
  maxChars?: number;
  includeSystem?: boolean;
}

function normalizeBudget(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (typeof value !== "number") return 0;
  if (Number.isNaN(value)) return 0;
  if (value <= 0) return 0;
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

function partitionEntries(entries: readonly SessionEntry[], includeSystem: boolean): {
  system: SessionEntry[];
  normal: SessionEntry[];
} {
  const system: SessionEntry[] = [];
  const normal: SessionEntry[] = [];
  for (const entry of entries) {
    if (entry.role === "system") {
      if (includeSystem) system.push(entry);
      continue;
    }
    normal.push(entry);
  }
  return { system, normal };
}

function fitsBudget(keptCount: number, usedChars: number, length: number, maxChars: number): boolean {
  if (keptCount === 0) return true;
  return usedChars + length <= maxChars;
}

function selectRecentNormal(normal: readonly SessionEntry[], maxMessages: number, maxChars: number): SessionEntry[] {
  const kept: SessionEntry[] = [];
  let usedChars = 0;
  for (let index = normal.length - 1; index >= 0; index -= 1) {
    if (kept.length >= maxMessages) break;
    const entry = normal[index]!;
    if (!fitsBudget(kept.length, usedChars, entry.content.length, maxChars)) break;
    kept.push(entry);
    usedChars += entry.content.length;
  }
  kept.reverse();
  return kept;
}

export function trimWindow(entries: readonly SessionEntry[], options: TrimWindowOptions = {}): SessionEntry[] {
  const includeSystem = options.includeSystem !== false;
  const maxMessages = normalizeBudget(options.maxMessages);
  const maxChars = normalizeBudget(options.maxChars);
  const { system, normal } = partitionEntries(entries, includeSystem);
  if (maxMessages === 0) return system;
  if (maxChars === 0) return system;
  return [...system, ...selectRecentNormal(normal, maxMessages, maxChars)];
}
