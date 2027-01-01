// SPDX-License-Identifier: MPL-2.0
/**
 * Safe full-text query construction and display snippets.
 *
 * FTS5 indexing uses unicode61 over a normalized search column where CJK
 * characters are space-separated, so a quoted phrase `"你 好"` matches a
 * continuous `你好` substring. Every user term is reduced to word/CJK runs and
 * wrapped in a quoted FTS phrase; operators, quotes and punctuation can never
 * reach the FTS grammar as syntax. When FTS5 is unavailable, the same terms
 * drive parameterized `LIKE ... ESCAPE '\'` queries.
 */
import type { HostDatabase } from "@roost/sdk";
import { MESSAGE_SEARCH_MAX_TERMS, MESSAGE_SEARCH_QUERY_MAX_CHARS } from "./types.js";
const TERM_CHAR_RE = /[\p{L}\p{N}_]/u;
const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3040, 0x30ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xac00, 0xd7af],
  [0xf900, 0xfaff],
  [0x20000, 0x2ebef],
];
const MAX_TERM_CODE_POINTS = 64;
const SNIPPET_MAX_CODE_POINTS = 160;
const SNIPPET_CONTEXT_BEFORE = 48;
function isCjkCodePoint(cp: number): boolean {
  return CJK_RANGES.some(([start, end]) => cp >= start && cp <= end);
}
/** Space-separate CJK characters so unicode61 emits one token per character. */
export function normalizeForFts(text: string): string {
  let out = "";
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    out += isCjkCodePoint(cp) ? ` ${char} ` : char;
  }
  return out.replace(/\s+/g, " ").trim();
}
export function truncateCodePoints(text: string, maxCodePoints: number): string {
  if (text.length <= maxCodePoints) return text;
  let count = 0;
  let index = 0;
  for (const char of text) {
    if (count >= maxCodePoints) break;
    count += 1;
    index += char.length;
  }
  return text.slice(0, index);
}
/** Extract bounded word/CJK terms from an arbitrary query string. */
export function extractSearchTerms(query: unknown): string[] {
  if (typeof query !== "string") return [];
  const bounded = truncateCodePoints(query, MESSAGE_SEARCH_QUERY_MAX_CHARS);
  const terms: string[] = [];
  const seen = new Set<string>();
  let current = "";
  const flush = (): void => {
    if (current.length === 0) return;
    const term = truncateCodePoints(current, MAX_TERM_CODE_POINTS);
    const key = term.toLowerCase();
    if (!seen.has(key) && terms.length < MESSAGE_SEARCH_MAX_TERMS) {
      seen.add(key);
      terms.push(term);
    }
    current = "";
  };
  for (const char of bounded) {
    if (TERM_CHAR_RE.test(char)) {
      current += char;
    } else {
      flush();
    }
  }
  flush();
  return terms;
}
/** Build a quoted FTS5 MATCH expression; returns null when there are no terms. */
export function buildFtsQuery(query: unknown): string | null {
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return null;
  const phrases = terms.map((term) => `"${normalizeForFts(term).replace(/"/g, '""')}"`);
  return phrases.join(" AND ");
}
export function escapeLike(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}
export function buildLikeTerms(query: unknown): string[] {
  return extractSearchTerms(query).slice(0, 8);
}
function maskSnippetText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("***");
  }
  out = out.replace(/data:[^\s]+/gi, "[data]");
  out = out.replace(/https?:\/\/[^\s]+/gi, "[url]");
  out = out.replace(/[A-Za-z0-9+/=_-]{64,}/g, "[redacted]");
  out = out.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
  out = out.replace(/\s+/g, " ").trim();
  return out;
}
function findTermIndex(text: string, terms: readonly string[]): number {
  let best = -1;
  const lower = text.toLowerCase();
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (needle.length === 0) continue;
    const found = lower.indexOf(needle);
    if (found === -1) continue;
    if (best === -1) {
      best = found;
      continue;
    }
    if (found < best) best = found;
  }
  if (best === -1) return -1;
  return [...text.slice(0, best)].length;
}
/** Bounded, display-safe snippet around the first matching term. */
export function buildSnippet(content: string, terms: readonly string[], secrets: readonly string[] = []): string {
  const safe = maskSnippetText(content, secrets);
  if (safe.length === 0) return "";
  const chars = [...safe];
  const foundCharIndex = findTermIndex(safe, terms);
  const max = SNIPPET_MAX_CODE_POINTS;
  if (chars.length <= max) return safe;
  const matchStart = foundCharIndex === -1 ? 0 : foundCharIndex;
  const start = Math.max(0, Math.min(matchStart - SNIPPET_CONTEXT_BEFORE, chars.length - max));
  const hasPrefix = start > 0;
  const bodyBudget = max - (hasPrefix ? 1 : 0) - 1;
  const slice = chars.slice(start, start + bodyBudget).join("").trimEnd();
  return `${hasPrefix ? "…" : ""}${slice}…`;
}
/** Probe whether the host SQLite build has FTS5 compiled in. */
export function detectFts5(db: HostDatabase): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.__roost_messages_fts_probe USING fts5(x)");
  } catch {
    return false;
  }
  try {
    db.exec("DROP TABLE temp.__roost_messages_fts_probe");
  } catch {
    /* probe table lives only in the temp schema */
  }
  return true;
}
