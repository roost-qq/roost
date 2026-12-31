// SPDX-License-Identifier: MPL-2.0
/** Bounded magic-byte sniffing and MIME/active-content policy (ADR-0006 §7). Never trusts extensions. */
import { FileStoreError, FILE_ERROR_CODES } from "@roost/sdk";
export const SNIFF_BYTES = 64;
export type SniffFamily =
  | "png" | "jpeg" | "gif" | "webp" | "bmp" | "avif" | "pdf" | "zip"
  | "mpeg-audio" | "ogg" | "mp4" | "html" | "svg" | "unknown";
interface SignatureRule { family: SniffFamily; offset: number; bytes: readonly number[]; extraOffset?: number; extraBytes?: readonly number[] }
const SIGNATURES: readonly SignatureRule[] = [
  { family: "png", offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { family: "jpeg", offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { family: "gif", offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { family: "gif", offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  { family: "webp", offset: 0, bytes: [0x52, 0x49, 0x46, 0x46], extraOffset: 8, extraBytes: [0x57, 0x45, 0x42, 0x50] },
  { family: "bmp", offset: 0, bytes: [0x42, 0x4d] },
  { family: "pdf", offset: 0, bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { family: "zip", offset: 0, bytes: [0x50, 0x4b, 0x03, 0x04] },
  { family: "zip", offset: 0, bytes: [0x50, 0x4b, 0x05, 0x06] },
  { family: "zip", offset: 0, bytes: [0x50, 0x4b, 0x07, 0x08] },
  { family: "mpeg-audio", offset: 0, bytes: [0x49, 0x44, 0x33] },
  { family: "ogg", offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] },
];
const FAMILY_DEFAULT_MIME: Record<string, string> = {
  png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
  pdf: "application/pdf", zip: "application/zip", "mpeg-audio": "audio/mpeg", ogg: "audio/ogg", mp4: "video/mp4",
  html: "text/html", svg: "image/svg+xml",
};
const MIME_FAMILIES: Record<string, readonly SniffFamily[]> = {
  "image/png": ["png"], "image/jpeg": ["jpeg"], "image/jpg": ["jpeg"], "image/gif": ["gif"],
  "image/webp": ["webp"], "image/bmp": ["bmp"], "image/x-ms-bmp": ["bmp"], "image/avif": ["avif"],
  "application/pdf": ["pdf"], "application/zip": ["zip"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["zip"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["zip"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["zip"],
  "application/epub+zip": ["zip"],
  "audio/mpeg": ["mpeg-audio"], "audio/mp3": ["mpeg-audio"], "audio/ogg": ["ogg"], "video/ogg": ["ogg"], "application/ogg": ["ogg"],
  "video/mp4": ["mp4"], "audio/mp4": ["mp4"], "video/quicktime": ["mp4"],
};
const BINARY_FAMILIES = new Set<SniffFamily>(["png", "jpeg", "gif", "webp", "bmp", "avif", "pdf", "zip", "mpeg-audio", "ogg", "mp4"]);
const ACTIVE_MARKUP_PREFIXES = ["<!doctype html", "<html", "<head", "<body", "<script"];
const matchesAt = (bytes: Uint8Array, offset: number, pattern: readonly number[]): boolean =>
  pattern.every((b, i) => offset + i < bytes.byteLength && bytes[offset + i] === b);
const ruleMatches = (bytes: Uint8Array, rule: SignatureRule): boolean =>
  matchesAt(bytes, rule.offset, rule.bytes) && (rule.extraBytes === undefined || matchesAt(bytes, rule.extraOffset ?? 0, rule.extraBytes));
const asciiLower = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b).toLowerCase()).join("");
function stripMarkupLead(prefix: Uint8Array): string {
  const bom = matchesAt(prefix, 0, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  const raw = asciiLower(prefix.subarray(bom, Math.min(prefix.byteLength, SNIFF_BYTES))).trimStart();
  if (!raw.startsWith("<?xml")) return raw;
  const close = raw.indexOf("?>");
  return close === -1 ? raw : raw.slice(close + 2).trimStart();
}
const isSvgMarkup = (text: string): boolean => text.startsWith("<svg") && (text.length === 4 || /[\s>/]/.test(text[4]!));
function detectActiveMarkup(prefix: Uint8Array): "html" | "svg" | undefined {
  const text = stripMarkupLead(prefix);
  if (ACTIVE_MARKUP_PREFIXES.some((p) => text.startsWith(p))) return "html";
  if (isSvgMarkup(text)) return "svg";
  return undefined;
}
function containerFamilyOf(prefix: Uint8Array): SniffFamily | undefined {
  if (!matchesAt(prefix, 4, [0x66, 0x74, 0x79, 0x70])) return undefined;
  const brand = asciiLower(prefix.subarray(8, 12));
  return brand === "avif" || brand === "avis" ? "avif" : "mp4";
}
const isMpegFrameSync = (b: Uint8Array): boolean => b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0;
function binaryFamilyOf(prefix: Uint8Array): SniffFamily {
  const sig = SIGNATURES.find((rule) => ruleMatches(prefix, rule));
  if (sig) return sig.family;
  const ftyp = containerFamilyOf(prefix);
  if (ftyp) return ftyp;
  return isMpegFrameSync(prefix) ? "mpeg-audio" : "unknown";
}
export function sniffPrefix(prefix: Uint8Array): { family: SniffFamily; hasNul: boolean } {
  const slice = prefix.subarray(0, SNIFF_BYTES);
  const binary = binaryFamilyOf(slice);
  const active = binary === "unknown" ? detectActiveMarkup(slice) : undefined;
  return { family: active ?? binary, hasNul: slice.includes(0) };
}
interface MimeCheckInput { contentType: string; family: SniffFamily; hasNul: number }
interface ActiveCheckInput { contentType?: string; family: "html" | "svg"; allowActive: boolean }
interface DeclaredInput { contentType: string; family: SniffFamily; hasNul: boolean; allowActive: boolean }
const mimeErr = (m: string): FileStoreError => new FileStoreError(FILE_ERROR_CODES.MIME_MISMATCH, m);
const isActiveMime = (ct: string): boolean => ct === "text/html" || ct === "image/svg+xml";
const isActiveFamily = (family: SniffFamily): family is "html" | "svg" => family === "html" || family === "svg";
const isTextMime = (ct: string): boolean => ct.startsWith("text/") || ct === "application/json";
const isBinaryTextConflict = (hasNul: boolean, family: SniffFamily): boolean => hasNul || BINARY_FAMILIES.has(family);
const isForbiddenImageClaim = (ct: string, family: SniffFamily): boolean => ct.startsWith("image/") && BINARY_FAMILIES.has(family);
const isKnownMimeFamilyMatch = (ct: string, family: SniffFamily): boolean => MIME_FAMILIES[ct]!.includes(family);
function checkActiveDeclared(input: { contentType: string; family: SniffFamily; allowActive: boolean }): string {
  if (!input.allowActive) throw mimeErr("filestore: active HTML/SVG MIME is disabled by default");
  if (BINARY_FAMILIES.has(input.family)) throw mimeErr("filestore: binary signature conflicts with active MIME");
  return input.contentType;
}
function checkTextOrImageMime(input: { contentType: string; family: SniffFamily; hasNul: boolean }): string {
  if (isTextMime(input.contentType)) {
    if (isBinaryTextConflict(input.hasNul, input.family)) throw mimeErr("filestore: binary content cannot be declared as text");
    return input.contentType;
  }
  if (isForbiddenImageClaim(input.contentType, input.family)) throw mimeErr("filestore: image subtype does not match content signature");
  return input.contentType;
}
function checkDeclaredMime(input: DeclaredInput): string {
  if (isActiveMime(input.contentType)) return checkActiveDeclared({ ...input, allowActive: input.allowActive });
  if (Object.hasOwn(MIME_FAMILIES, input.contentType)) {
    if (!isKnownMimeFamilyMatch(input.contentType, input.family)) throw mimeErr("filestore: magic bytes do not match declared contentType");
    return input.contentType;
  }
  return checkTextOrImageMime(input);
}
const isAllowedActivePair = (input: ActiveCheckInput, activeMime: string): boolean =>
  input.contentType === undefined || input.contentType === activeMime || (input.family === "svg" && input.contentType === "text/html");
function checkActiveSniffed(input: ActiveCheckInput): string {
  const activeMime = FAMILY_DEFAULT_MIME[input.family]!;
  if (!input.allowActive) throw mimeErr("filestore: active HTML/SVG content is not allowed");
  if (isAllowedActivePair(input, activeMime)) return input.contentType ?? activeMime;
  throw new FileStoreError(FILE_ERROR_CODES.MIME_MISMATCH, "filestore: active markup bytes do not match declared contentType");
}
export function resolveAndCheckMime(input: { prefix: Uint8Array; contentType?: string; allowActiveContent: boolean }): string {
  const { family, hasNul } = sniffPrefix(input.prefix);
  if (isActiveFamily(family)) return checkActiveSniffed({ contentType: input.contentType, family, allowActive: input.allowActiveContent });
  if (input.contentType !== undefined) return checkDeclaredMime({ contentType: input.contentType, family, hasNul, allowActive: input.allowActiveContent });
  return family === "unknown" ? "application/octet-stream" : FAMILY_DEFAULT_MIME[family]!;
}
