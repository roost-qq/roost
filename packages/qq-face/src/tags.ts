// SPDX-License-Identifier: MPL-2.0
/**
 * QQ inbound face tag normalization and raw `<faceType=...>` markup parsing.
 *
 * Inbound `<faceType=…>` tag fields are normalized into a neutral
 * `NormalizedFaceSegment` (faceType=1 system face with authoritative `ext`
 * name, faceType=4/6 sticker with `ext` name only, unknown → safe placeholder).
 * The raw tag scanner is shared by inbound dispatch parsing and outbound
 * sanitization so both directions agree on what counts as valid markup.
 */
import { CANONICAL_FACE_MARKS, type Message, type NormalizedFaceSegment } from "@roost/sdk";
import { renderStickerFaceMark, renderSystemFaceMark } from "@roost/face-markup";
import { faceNameById } from "./table.js";

/** faceType of QQ system (yellow) faces; faceId shares the code table space. */
export const QQ_FACE_TYPE_SYSTEM = 1;
/** faceType of stickers/super faces; faceId is NOT a system-face id. */
export const QQ_FACE_TYPES_STICKER: readonly number[] = [4, 6];

const EXT_MAX_LENGTH = 512;
const EXT_NAME_MAX = 12;
const SYSTEM_EXT_NAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9+/!！·_-]+$/;
/**
 * Chars that would break or forge canonical face markup: angle/bracket
 * separators (`<`, `>`, `[`, `]`, `【`, `】`), C0/C1 controls, Unicode
 * line/paragraph separators, bidi direction controls and zero-width/
 * invisible formatting characters. A sticker name containing any of these is
 * rejected so rendering can never leave residue like `]`-suffixes or nest a
 * `【表情: ...】` mark inside a sticker label.
 */
const CONTROL_OR_ANGLE_RE = /[<>[\]【】\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\uFEFF]/;

/** Strict base64 -> UTF-8 decode; returns undefined on any malformed input. */
function decodeBase64Utf8(input: { ext: string }): string | undefined {
  try {
    const binary = atob(input.ext);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  return !Array.isArray(value);
}

/** Validate the decoded ext JSON envelope and extract its text field. */
function extTextOf(input: { decoded: string }): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.decoded);
  } catch {
    return undefined;
  }
  if (!isRecordObject(parsed)) return undefined;
  const text = parsed.text;
  if (typeof text !== "string") return undefined;
  return boundedExtName({ text });
}

function boundedExtName(input: { text: string }): string | undefined {
  const trimmed = input.text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > EXT_NAME_MAX) return undefined;
  return trimmed;
}

/** Bounded ext decode: rejects empty/overlength payloads before decoding. */
function decodeExtText(input: { ext: string }): string | undefined {
  if (input.ext.length === 0 || input.ext.length > EXT_MAX_LENGTH) return undefined;
  const decoded = decodeBase64Utf8({ ext: input.ext });
  return decoded === undefined ? undefined : extTextOf({ decoded });
}

/** Authoritative system-face name from `ext` (strict charset, ≤12 chars). */
export function systemFaceNameFromExt(input: { ext: string }): string | undefined {
  const text = decodeExtText({ ext: input.ext });
  return text !== undefined && SYSTEM_EXT_NAME_RE.test(text) ? text : undefined;
}

/**
 * Sticker display name from `ext` (markup-reserved separators and control/
 * invisible chars rejected — shares the safe-charset policy with system face
 * names). Invalid names return undefined so callers degrade to the bare
 * `[表情包]` mark; the raw payload is never echoed back.
 */
export function stickerFaceNameFromExt(input: { ext: string }): string | undefined {
  const text = decodeExtText({ ext: input.ext });
  if (text === undefined) return undefined;
  const stripped = text.replace(/^\[/, "").replace(/\]$/, "").trim();
  if (stripped.length === 0 || CONTROL_OR_ANGLE_RE.test(stripped)) return undefined;
  return stripped;
}

function numericFaceType(faceType: unknown): number | undefined {
  if (typeof faceType === "number") return Number.isSafeInteger(faceType) ? faceType : undefined;
  if (typeof faceType === "string" && /^\d+$/.test(faceType.trim())) return Number(faceType);
  return undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

interface RawFaceTagFields {
  faceType?: string | number;
  faceId?: string;
  ext?: string;
}

/** Raw traceability fields (`type:"face"` + as-provided faceType/faceId/ext). */
function rawFaceSegment(input: RawFaceTagFields): NormalizedFaceSegment {
  const faceType = typeof input.faceType === "string" || typeof input.faceType === "number" ? input.faceType : undefined;
  const faceId = optionalString(input.faceId);
  const ext = optionalString(input.ext);
  const raw: NormalizedFaceSegment = { type: "face" };
  if (faceType !== undefined) raw.faceType = faceType;
  if (faceId !== undefined) raw.faceId = faceId;
  if (ext !== undefined) raw.ext = ext;
  return raw;
}

/** faceType=1: ext name is authoritative, then the table; unknown -> 【表情】. */
function systemFaceSegment(input: { raw: NormalizedFaceSegment; faceId?: string; ext?: string }): NormalizedFaceSegment {
  let name: string | undefined;
  if (input.ext !== undefined) name = systemFaceNameFromExt({ ext: input.ext });
  const numericId = input.faceId !== undefined && /^\d+$/.test(input.faceId) ? Number(input.faceId) : undefined;
  if (name === undefined && numericId !== undefined) name = faceNameById({ id: numericId });
  return {
    ...input.raw,
    kind: "system",
    ...(name !== undefined ? { name } : {}),
    display: name !== undefined ? renderSystemFaceMark({ name }) : CANONICAL_FACE_MARKS.systemBare,
  };
}

/** faceType=4/6: ext name only — the system table is never consulted. */
function stickerFaceSegment(input: { raw: NormalizedFaceSegment; ext?: string }): NormalizedFaceSegment {
  const name = input.ext !== undefined ? stickerFaceNameFromExt({ ext: input.ext }) : undefined;
  return {
    ...input.raw,
    kind: "sticker",
    ...(name !== undefined ? { name } : {}),
    display: renderStickerFaceMark({ name }),
  };
}

/** Unknown/malformed faceType: safe placeholder, never a guessed name. */
function unknownFaceSegment(raw: NormalizedFaceSegment): NormalizedFaceSegment {
  return { ...raw, kind: "unknown", display: CANONICAL_FACE_MARKS.unknownFace };
}

/**
 * Normalize structurally parsed `<faceType=…>` fields into a neutral
 * `NormalizedFaceSegment`. Only faceType=1 may consult the system face table;
 * stickers (4/6) take their name from `ext` and never touch that table, so
 * `faceId="0"` can never degrade into 惊讶.
 */
export function normalizeFaceTag(input: RawFaceTagFields): NormalizedFaceSegment {
  const raw = rawFaceSegment(input);
  const type = numericFaceType(raw.faceType);
  if (type === QQ_FACE_TYPE_SYSTEM) {
    return systemFaceSegment({ raw, faceId: optionalString(input.faceId), ext: optionalString(input.ext) });
  }
  if (type !== undefined && QQ_FACE_TYPES_STICKER.includes(type)) {
    return stickerFaceSegment({ raw, ext: optionalString(input.ext) });
  }
  return unknownFaceSegment(raw);
}

export type FaceSegment = NormalizedFaceSegment;

const FACE_OPEN = "<faceType=";
const MAX_FACE_TAG_LENGTH = 1024;
const FACE_TAG_PATTERN = /<faceType=((?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^<>"'])*)>/g;
const FACE_TOKEN_PATTERN = /(?:[^,"']|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')+/g;

function unquoteToken(input: { raw: string }): string | undefined {
  const value = input.raw.trim();
  if (value.length === 0) return "";
  const first = value[0]!;
  if (first !== '"' && first !== "'") return value;
  if (value.length < 2 || value[value.length - 1] !== first) return undefined;
  return value.slice(1, -1).replace(/\\(["'\\])/g, "$1");
}

interface ParsedRawFaceFields {
  faceType: number | string;
  faceId?: string;
  ext?: string;
}

function parseFaceAttribute(input: { token: string; raw: ParsedRawFaceFields }): boolean {
  const separator = input.token.indexOf("=");
  if (separator <= 0) return false;
  const key = input.token.slice(0, separator).trim().toLowerCase();
  const value = unquoteToken({ raw: input.token.slice(separator + 1) });
  if (value === undefined) return false;
  if (key === "faceid") input.raw.faceId = value;
  else if (key === "ext") input.raw.ext = value;
  return true;
}

function parseFaceType(input: { raw: string }): number | string | undefined {
  const rawType = unquoteToken({ raw: input.raw });
  if (rawType === undefined || rawType.length === 0) return undefined;
  const numeric = /^\d+$/.test(rawType) ? Number(rawType) : Number.NaN;
  return Number.isSafeInteger(numeric) ? numeric : rawType;
}

function parseFaceAttributes(input: { tokens: string[]; raw: ParsedRawFaceFields }): boolean {
  for (const token of input.tokens) {
    const trimmed = token.trim();
    if (trimmed.length === 0) continue;
    if (!parseFaceAttribute({ token: trimmed, raw: input.raw })) return false;
  }
  return true;
}

function parseFaceBody(input: { body: string }): FaceSegment | undefined {
  const tokens = input.body.match(FACE_TOKEN_PATTERN) ?? [];
  if (tokens.length === 0) return undefined;
  const faceType = parseFaceType({ raw: tokens[0]! });
  if (faceType === undefined) return undefined;
  const raw: ParsedRawFaceFields = { faceType };
  return parseFaceAttributes({ tokens: tokens.slice(1), raw }) ? normalizeFaceTag(raw) : undefined;
}

function parseFaceMatch(match: RegExpExecArray): FaceSegment | undefined {
  if (match[0].length > MAX_FACE_TAG_LENGTH) return undefined;
  return parseFaceBody({ body: match[1] ?? "" });
}

/** Parse inbound QQ content into ordered text/face segments; malformed markup stays as text. */
export function parseContentSegments(content: string): Message["segments"] {
  if (typeof content !== "string" || content.length === 0) return [{ type: "text", text: "" }];
  const segments: Message["segments"] = [];
  let text = "";
  let last = 0;
  const pushText = (): void => {
    if (text.length === 0) return;
    segments.push({ type: "text", text });
    text = "";
  };
  FACE_TAG_PATTERN.lastIndex = 0;
  let match = FACE_TAG_PATTERN.exec(content);
  while (match) {
    const segment = parseFaceMatch(match);
    if (segment) {
      text += content.slice(last, match.index);
      pushText();
      segments.push(segment);
      last = match.index + match[0].length;
    }
    match = FACE_TAG_PATTERN.exec(content);
  }
  text += content.slice(last);
  pushText();
  if (segments.length === 0) segments.push({ type: "text", text: "" });
  return segments;
}

function stripMalformed(input: { text: string; malformed: () => string }): string {
  return input.text.includes(FACE_OPEN) ? input.text.split(FACE_OPEN).join(input.malformed()) : input.text;
}

/**
 * Replace every raw `<faceType=...>` marker (including malformed prefixes) in
 * outbound text so raw markup never reaches the platform payload. Parsed tags
 * are handed to `placeholder` (rendered canonically); malformed prefixes are
 * handed to `malformed` (dropped by the current pipeline).
 */
export function replaceFaceMarkers(input: {
  text: string;
  placeholder: (segment: FaceSegment) => string;
  malformed: () => string;
}): string {
  const text = input.text;
  if (typeof text !== "string" || text.length === 0) return "";
  let out = "";
  let last = 0;
  FACE_TAG_PATTERN.lastIndex = 0;
  let match = FACE_TAG_PATTERN.exec(text);
  while (match) {
    out += stripMalformed({ text: text.slice(last, match.index), malformed: input.malformed });
    const segment = parseFaceMatch(match);
    out += segment ? input.placeholder(segment) : input.malformed();
    last = match.index + match[0].length;
    match = FACE_TAG_PATTERN.exec(text);
  }
  out += stripMalformed({ text: text.slice(last), malformed: input.malformed });
  return out;
}
