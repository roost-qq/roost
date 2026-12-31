// SPDX-License-Identifier: MPL-2.0
/**
 * Pure QQ face outbound planning.
 *
 * `planFaceOutbound` turns untrusted model text into ordered text/face
 * segments: canonical `【表情: 名称】` marks (full/half-width colon, whitespace,
 * aliases) resolve through the QQ face table; unknown names, sticker marks,
 * truncated tails, legacy `[face:N]` placeholders and raw `<faceType=...>`
 * markup are dropped/converted without leaving literal markup or control
 * characters. It NEVER encodes `0x14`: QQ outbound now sends faces as media
 * images (or strips them when images are unavailable).
 */
import { renderSystemFaceMark, stripLegacyFacePlaceholders } from "@roost/face-markup";
import { faceIdByName, faceNameById } from "./table.js";
import { replaceFaceMarkers } from "./tags.js";
import { readTextInput, sanitizeOutboundText } from "./text.js";

export { sanitizeOutboundText } from "./text.js";

export interface FaceOutboundSegmentText {
  kind: "text";
  text: string;
}

export interface FaceOutboundSegmentFace {
  kind: "face";
  name: string;
  faceId: number;
}

/** Ordered outbound plan segment: literal text or a resolvable system face. */
export type FaceOutboundSegment = FaceOutboundSegmentText | FaceOutboundSegmentFace;

const SYSTEM_MARK_RE = /【表情\s*[:：]\s*([^】\n]{1,32}?)】/g;
const STICKER_MARK_RE = /\[表情包\s*[:：]\s*([^\]\n]{1,32}?)\]|\[表情包\]/g;
const SYSTEM_PARTIAL_RE = /【表情[^】]*$/;
const STICKER_PARTIAL_RE = /\[表情包[^\]]*$/;
const RESIDUAL_PATTERNS = [
  /【表情[^】]*】?/g,
  /\[表情包[^\]]*\]?/g,
  /\[face(?::[^\]\n]{0,64})?\]?/g,
  /<faceType=[^>]*>?/g,
];

function scrubResidualMarkers(text: string): string {
  if (text.length === 0) return "";
  return RESIDUAL_PATTERNS.reduce((current, pattern) => current.replace(pattern, ""), text);
}

interface MarkToken {
  start: number;
  end: number;
  kind: "system" | "sticker";
  name?: string;
}

function scanPattern(input: {
  text: string;
  pattern: RegExp;
  kind: MarkToken["kind"];
  tokens: MarkToken[];
}): void {
  const matcher = new RegExp(input.pattern.source, "g");
  let match = matcher.exec(input.text);
  while (match) {
    const name = match[1]?.trim();
    input.tokens.push({
      start: match.index,
      end: match.index + match[0].length,
      kind: input.kind,
      ...(name === undefined ? {} : { name }),
    });
    match = matcher.exec(input.text);
  }
}

function scanCanonicalMarks(text: string): MarkToken[] {
  const tokens: MarkToken[] = [];
  scanPattern({ text, pattern: SYSTEM_MARK_RE, kind: "system", tokens });
  scanPattern({ text, pattern: STICKER_MARK_RE, kind: "sticker", tokens });
  tokens.sort((a, b) => a.start - b.start || a.end - b.end);
  return tokens;
}

function placeholderForRawTag(segment: { kind?: string; name?: string }): string {
  if (segment.kind !== "system") return "";
  if (typeof segment.name !== "string") return "";
  const id = faceIdByName({ name: segment.name });
  if (id === undefined) return "";
  return renderSystemFaceMark({ name: faceNameById({ id }) ?? segment.name });
}

function prepareText(raw: string): string {
  let text = sanitizeOutboundText({ text: raw });
  text = replaceFaceMarkers({ text, placeholder: placeholderForRawTag, malformed: () => "" });
  text = stripLegacyFacePlaceholders({ text });
  return text.replace(SYSTEM_PARTIAL_RE, "").replace(STICKER_PARTIAL_RE, "");
}

function appendText(input: { segments: FaceOutboundSegment[]; chunk: string }): void {
  const cleaned = scrubResidualMarkers(input.chunk);
  if (cleaned.trim().length === 0) return;
  const last = input.segments[input.segments.length - 1];
  if (last?.kind === "text") {
    last.text += cleaned;
    return;
  }
  input.segments.push({ kind: "text", text: cleaned });
}

function faceSegmentForName(name: string | undefined): FaceOutboundSegmentFace | undefined {
  if (name === undefined) return undefined;
  if (name.length === 0) return undefined;
  const faceId = faceIdByName({ name });
  if (faceId === undefined) return undefined;
  return { kind: "face", name: faceNameById({ id: faceId }) ?? name, faceId };
}

function appendToken(input: { segments: FaceOutboundSegment[]; token: MarkToken }): void {
  if (input.token.kind !== "system") return;
  const face = faceSegmentForName(input.token.name);
  if (face !== undefined) input.segments.push(face);
}

/**
 * Plan QQ face outbound segments from untrusted text.
 *
 * Accepts `{ text }` (repository convention) or a bare string. Output is an
 * ordered array of `{ kind: "text", text }` / `{ kind: "face", name, faceId }`;
 * adjacent text is merged, whitespace-only text chunks are omitted, and no
 * literal `【表情…`, `[face:…]`, `[表情包…`, `<faceType…` or control characters
 * (including `0x14`) survive in text segments.
 */
export function planFaceOutbound(input: { text: string } | string): FaceOutboundSegment[] {
  const raw = readTextInput(input);
  if (raw.length === 0) return [];
  const text = prepareText(raw);
  const tokens = scanCanonicalMarks(text);
  const segments: FaceOutboundSegment[] = [];
  let last = 0;
  for (const token of tokens) {
    appendText({ segments, chunk: text.slice(last, token.start) });
    appendToken({ segments, token });
    last = token.end;
  }
  appendText({ segments, chunk: text.slice(last) });
  return segments;
}
