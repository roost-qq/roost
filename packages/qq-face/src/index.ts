// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/qq-face — QQ official face semantics as a `FaceCodec` implementation.
 *
 * Inbound: structural `<faceType=…>` tag fields → normalized `face` segment
 * (`kind`/`name`/`display`) using faceType semantics (1 = system face, 4/6 =
 * sticker/super face) and the base64 `ext` payload as the authoritative name.
 * Outbound: canonical `【表情: 名称】` markup → `0x14 + faceId` wire encoding;
 * stickers and unknown names are dropped, never sent as literal text.
 * Only this package and the adapter that injects it know about `faceType`
 * spaces or the 0x14 encoding; the agent core stays platform-neutral.
 * Text/ext-taking helpers use structured input objects, matching the
 * repository's boundary conventions.
 */
import { CANONICAL_FACE_MARKS, type FaceCodec, type NormalizedFaceSegment } from "@roost/sdk";
import { renderStickerFaceMark, renderSystemFaceMark, replaceFaceMarks, stripFaceMarks } from "@roost/face-markup";
import { QQ_FACE_ALIASES, QQ_FACE_TABLE } from "./table.js";

export { QQ_FACE_ALIASES, QQ_FACE_TABLE } from "./table.js";

/** Wire prefix meaning "one face id follows" in QQ plain-text payloads. */
export const QQ_FACE_ENCODE_PREFIX = 0x14;
/** faceType of QQ system (yellow) faces; faceId shares the code table space. */
export const QQ_FACE_TYPE_SYSTEM = 1;
/** faceType of stickers/super faces; faceId is NOT a system-face id. */
export const QQ_FACE_TYPES_STICKER: readonly number[] = [4, 6];
/** Longest accepted face name (table lookup and canonical markup budget). */
export const QQ_FACE_NAME_MAX = 32;

const ID_BY_NAME = new Map<string, number>();
const NAME_BY_ID = new Map<number, string>();
for (const [name, id] of Object.entries(QQ_FACE_TABLE)) {
  ID_BY_NAME.set(name, id);
  if (!NAME_BY_ID.has(id)) NAME_BY_ID.set(id, name);
}
for (const [oldName, currentName] of Object.entries(QQ_FACE_ALIASES)) {
  const id = QQ_FACE_TABLE[currentName];
  if (id !== undefined) ID_BY_NAME.set(oldName, id);
}

function isUsableName(name: string): boolean {
  return name.length > 0 && name.length <= QQ_FACE_NAME_MAX;
}

/** Protocol faceId for a canonical or aliased name; undefined when unknown. */
export function faceIdByName(input: { name: string }): number | undefined {
  if (typeof input.name !== "string") return undefined;
  const trimmed = input.name.trim();
  if (!isUsableName(trimmed)) return undefined;
  return ID_BY_NAME.get(trimmed);
}

/** Primary name for a protocol faceId; undefined when unknown. */
export function faceNameById(input: { id: number }): string | undefined {
  return NAME_BY_ID.get(input.id);
}

const EXT_MAX_LENGTH = 512;
const EXT_NAME_MAX = 12;
const SYSTEM_EXT_NAME_RE = /^[\u4e00-\u9fa5A-Za-z0-9+/!！·_-]+$/;
const CONTROL_OR_ANGLE_RE = /[<>\u0000-\u001f]/;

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

/** Sticker display name from `ext` (control chars/angle brackets rejected). */
export function stickerFaceNameFromExt(input: { ext: string }): string | undefined {
  const text = decodeExtText({ ext: input.ext });
  if (text === undefined || CONTROL_OR_ANGLE_RE.test(text)) return undefined;
  const stripped = text.replace(/^\[/, "").replace(/\]$/, "").trim();
  return stripped.length > 0 ? stripped : undefined;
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

const ENCODED_FACE_RE = /\u0014([\s\S])/g;

function encodeFaceToken(input: { token: { kind: string; name?: string } }): string {
  if (input.token.kind !== "system" || input.token.name === undefined) return "";
  const id = faceIdByName({ name: input.token.name });
  return id === undefined ? "" : String.fromCharCode(QQ_FACE_ENCODE_PREFIX, id);
}

/**
 * Encode canonical `【表情: 名称】` markup into `0x14 + faceId`. Unknown
 * names, sticker marks and truncated tails are dropped without residue;
 * already-encoded text passes through unchanged (idempotent).
 */
export function encodeFaceMarks(input: { text: string }): string {
  if (typeof input.text !== "string" || input.text.length === 0) return "";
  return replaceFaceMarks({ text: input.text, replacer: (token) => encodeFaceToken({ token }) });
}

/** Remove all canonical face markup (system, sticker, tails) without encoding. */
export function stripAllFaceMarks(input: { text: string }): string {
  return stripFaceMarks(input);
}

/**
 * Decode `0x14 + faceId` wire pairs back into canonical markup. Unknown ids
 * keep the original pair (never lose body text).
 */
export function decodeFaceChars(input: { text: string }): string {
  if (typeof input.text !== "string" || !input.text.includes("\u0014")) {
    return typeof input.text === "string" ? input.text : "";
  }
  return input.text.replace(ENCODED_FACE_RE, (whole, ch: string) => {
    const name = faceNameById({ id: ch.charCodeAt(0) });
    return name === undefined ? whole : renderSystemFaceMark({ name });
  });
}

/**
 * QQ face codec: native 0x14 faces in plain-text messages; a markdown channel
 * would swallow control characters, so callers must strip in that case.
 */
export const qqFaceCodec: FaceCodec = {
  platform: "qq-official",
  supportsNativeFaces: true,
  markdownSafe: false,
  renderOutbound: (text: string): string => encodeFaceMarks({ text }),
  stripFaceMarks: (text: string): string => stripFaceMarks({ text }),
};
