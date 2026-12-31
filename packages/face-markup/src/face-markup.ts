// SPDX-License-Identifier: MPL-2.0
/**
 * Platform-neutral canonical face markup: recognition, stripping, replacement
 * and rendering helpers shared by the agent core and every adapter. Contains
 * no platform code table and no wire encoding; platform behavior lives behind
 * the `FaceCodec` contract (`@roost/sdk`). Text-taking helpers use structured
 * input objects, matching the repository's boundary conventions.
 */
import { CANONICAL_FACE_MARKS, type FaceCodec, type FaceKind } from "@roost/sdk";

export const FACE_MARK_NAME_MAX = 32;

/** `【表情: 名称】` / `【表情：名称】` (full/half-width colon, whitespace tolerated). */
const SYSTEM_MARK_RE = /【表情\s*[:：]\s*([^】\n]{1,32}?)】/g;
/** `[表情包: 名称]` / `[表情包]` — context-only, never sendable. */
const STICKER_MARK_RE = /\[表情包\s*[:：]\s*([^\]\n]{1,32}?)\]|\[表情包\]/g;
/** Truncated system mark tail (`【表情: 微`). */
const SYSTEM_PARTIAL_RE = /【表情[^】]*$/;
/** Truncated sticker mark tail (`[表情包: 名`). */
const STICKER_PARTIAL_RE = /\[表情包[^\]]*$/;
/** Legacy `[face:N]` / `[face]` placeholders; never produced, always removed. */
const LEGACY_PLACEHOLDER_RE = /\[face(?::[^\]\n]{1,64}?)?\]/g;
/**
 * Every span the outbound cleaners may remove around legacy placeholders and
 * raw `<faceType=...>` markup (closed or truncated). Splitters protect these
 * ranges so a chunk boundary can never orphan half markup like `[f` or
 * `ace:1]tail` that survives sanitization as literal residue.
 */
const REMOVABLE_RANGE_RES: readonly RegExp[] = [
  /\[face(?::[^\]\n]{0,64})?\]?/g,
  /<faceType=[^>]*>?/g,
];

export interface FaceMarkToken {
  kind: "system" | "sticker";
  name?: string;
  raw: string;
  start: number;
  end: number;
}

interface RecordedMatch {
  kind: FaceMarkToken["kind"];
  name: string | undefined;
  match: RegExpExecArray;
}

function recordMatch(input: { tokens: FaceMarkToken[]; recorded: RecordedMatch }): void {
  input.tokens.push({
    kind: input.recorded.kind,
    name: input.recorded.name,
    raw: input.recorded.match[0],
    start: input.recorded.match.index,
    end: input.recorded.match.index + input.recorded.match[0].length,
  });
}

function scanSystemMarks(input: { text: string; tokens: FaceMarkToken[] }): void {
  SYSTEM_MARK_RE.lastIndex = 0;
  let match = SYSTEM_MARK_RE.exec(input.text);
  while (match) {
    recordMatch({ tokens: input.tokens, recorded: { kind: "system", name: (match[1] ?? "").trim(), match } });
    match = SYSTEM_MARK_RE.exec(input.text);
  }
}

function scanStickerMarks(input: { text: string; tokens: FaceMarkToken[] }): void {
  STICKER_MARK_RE.lastIndex = 0;
  let match = STICKER_MARK_RE.exec(input.text);
  while (match) {
    const name = match[1] === undefined ? undefined : (match[1] ?? "").trim();
    recordMatch({ tokens: input.tokens, recorded: { kind: "sticker", name, match } });
    match = STICKER_MARK_RE.exec(input.text);
  }
}

function scanPartialMarkTails(input: { text: string; tokens: FaceMarkToken[] }): void {
  const tail = SYSTEM_PARTIAL_RE.exec(input.text);
  if (tail) recordMatch({ tokens: input.tokens, recorded: { kind: "system", name: undefined, match: tail } });
  const stickerTail = STICKER_PARTIAL_RE.exec(input.text);
  if (stickerTail) recordMatch({ tokens: input.tokens, recorded: { kind: "sticker", name: undefined, match: stickerTail } });
}

function scanMarks(input: { text: string; includePartial: boolean }): FaceMarkToken[] {
  const tokens: FaceMarkToken[] = [];
  scanSystemMarks({ text: input.text, tokens });
  scanStickerMarks({ text: input.text, tokens });
  if (input.includePartial) scanPartialMarkTails({ text: input.text, tokens });
  tokens.sort((a, b) => a.start - b.start || a.end - b.end);
  return tokens;
}

/** Parse canonical face marks (without truncated tails) in document order. */
export function parseFaceMarks(input: { text: string }): FaceMarkToken[] {
  if (typeof input.text !== "string" || input.text.length === 0) return [];
  return scanMarks({ text: input.text, includePartial: false });
}

/**
 * Half-open `[start, end)` spans of every canonical mark including truncated
 * tails, plus every removable legacy-placeholder / raw-tag span. Used by
 * reply splitters and truncators so marks are never cut in half.
 */
export function scanFaceMarkRanges(input: { text: string }): Array<[number, number]> {
  if (typeof input.text !== "string" || input.text.length === 0) return [];
  const ranges: Array<[number, number]> = scanMarks({ text: input.text, includePartial: true })
    .map((token) => [token.start, token.end] as [number, number]);
  for (const pattern of REMOVABLE_RANGE_RES) {
    const matcher = new RegExp(pattern.source, "g");
    let match = matcher.exec(input.text);
    while (match) {
      ranges.push([match.index, match.index + match[0].length]);
      match = matcher.exec(input.text);
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return ranges;
}

/**
 * True when a reply chunk consists only of never-sendable markup (and/or
 * whitespace): legacy `[face:N]` placeholders (closed or truncated) and raw
 * inbound `<faceType=...>` tags — the same spans reported by
 * `scanFaceMarkRanges`. Canonical marks are NOT included: adapters decide how
 * to render them (QQ sends face images). Delivery layers skip such chunks
 * instead of failing the batch, since adapters would sanitize them to empty
 * and a rejected empty send would drop every remaining chunk.
 */
export function isCleanupOnlyText(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  let cleaned = text;
  for (const pattern of REMOVABLE_RANGE_RES) {
    cleaned = cleaned.replace(new RegExp(pattern.source, "g"), "");
  }
  return cleaned.trim().length === 0;
}

function hasCanonicalMark(input: { text: string }): boolean {
  return input.text.includes("【表情") || input.text.includes("[表情包");
}

function dropPartialTails(text: string): string {
  return text.replace(SYSTEM_PARTIAL_RE, "").replace(STICKER_PARTIAL_RE, "");
}

/** Remove every canonical face mark (system, sticker and truncated tails). */
export function stripFaceMarks(input: { text: string }): string {
  if (typeof input.text !== "string" || !hasCanonicalMark({ text: input.text })) {
    return typeof input.text === "string" ? input.text : "";
  }
  return input.text
    .replace(SYSTEM_MARK_RE, "")
    .replace(STICKER_MARK_RE, "")
    .replace(SYSTEM_PARTIAL_RE, "")
    .replace(STICKER_PARTIAL_RE, "");
}

/** Replace every canonical face mark via `replacer`; truncated tails are dropped. */
export function replaceFaceMarks(input: { text: string; replacer: (token: FaceMarkToken) => string }): string {
  if (typeof input.text !== "string" || input.text.length === 0) return "";
  const tokens = scanMarks({ text: input.text, includePartial: false });
  if (tokens.length === 0) return dropPartialTails(input.text);
  let out = "";
  let last = 0;
  for (const token of tokens) {
    out += input.text.slice(last, token.start);
    out += input.replacer(token);
    last = token.end;
  }
  return dropPartialTails(out + input.text.slice(last));
}

/** Canonical system face mark for a known name. */
export function renderSystemFaceMark(input: { name: string }): string {
  return `${CANONICAL_FACE_MARKS.systemOpen}${input.name}${CANONICAL_FACE_MARKS.systemClose}`;
}

/** Canonical sticker mark (context-only; never encodable). */
export function renderStickerFaceMark(input: { name?: string }): string {
  if (typeof input.name === "string" && input.name.length > 0) {
    return `${CANONICAL_FACE_MARKS.stickerOpen}${input.name}${CANONICAL_FACE_MARKS.stickerClose}`;
  }
  return CANONICAL_FACE_MARKS.stickerBare;
}

/** kind/name-based canonical text for a face segment record. */
function renderTypedFaceSegment(input: { record: Record<string, unknown> }): string {
  const name = typeof input.record.name === "string" ? input.record.name : undefined;
  const kind: FaceKind = input.record.kind === "system" || input.record.kind === "sticker" ? input.record.kind : "unknown";
  if (kind === "system") return name ? renderSystemFaceMark({ name }) : CANONICAL_FACE_MARKS.systemBare;
  if (kind === "sticker") return renderStickerFaceMark({ name });
  return CANONICAL_FACE_MARKS.unknownFace;
}

/**
 * Render a structured `face` segment as canonical text. Prefers the adapter
 * provided `display`; falls back to `kind`/`name`; unknown or legacy segments
 * degrade to `[表情]` — the numeric `faceType` is never used as a name.
 */
export function renderFaceSegmentText(segment: unknown): string {
  if (typeof segment !== "object" || segment === null) return CANONICAL_FACE_MARKS.unknownFace;
  const record = segment as Record<string, unknown>;
  if (typeof record.display === "string" && record.display.length > 0) return record.display;
  return renderTypedFaceSegment({ record });
}

/** Remove legacy `[face:N]`/`[face]` placeholders left over from old turns. */
export function stripLegacyFacePlaceholders(input: { text: string }): string {
  if (typeof input.text !== "string" || !input.text.includes("[face")) {
    return typeof input.text === "string" ? input.text : "";
  }
  return input.text.replace(LEGACY_PLACEHOLDER_RE, "");
}

export interface TextFaceCodecOptions {
  platform: string;
  markdownSafe?: boolean;
}

/**
 * Generic fallback codec for platforms without native faces: canonical marks
 * are stripped (never encoded) and legacy placeholders removed. New platform
 * adapters can start here and replace `renderOutbound` with their own syntax.
 */
export function createTextFaceCodec(options: TextFaceCodecOptions): FaceCodec {
  const stripAll = (text: string): string => stripLegacyFacePlaceholders({ text: stripFaceMarks({ text }) });
  return {
    platform: options.platform,
    supportsNativeFaces: false,
    markdownSafe: options.markdownSafe ?? false,
    renderOutbound: stripAll,
    stripFaceMarks: (text: string): string => stripFaceMarks({ text }),
  };
}
