// SPDX-License-Identifier: MPL-2.0
/**
 * Shared text, hashing and base64 helpers for `@roost/qq-media`.
 * Zero Node built-ins: Web/ECMAScript APIs only.
 */

const CONTROL_FREE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const SURROGATE_RE = /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g;

function replaceLoneSurrogate(...groups: Array<string | undefined>): string {
  return groups[1] ?? "\uFFFD";
}

function replaceIn(input: { text: string }): string {
  return input.text.replace(SURROGATE_RE, replaceLoneSurrogate);
}

/** Replace lone UTF-16 surrogates with U+FFFD without touching valid pairs. */
export function replaceLoneSurrogates(text: string): string {
  if (typeof text !== "string") return "";
  if (text.length === 0) return "";
  return replaceIn({ text });
}

function splitsSurrogateAt(input: { text: string; cut: number }): boolean {
  const before = input.text.charCodeAt(input.cut - 1);
  const after = input.text.charCodeAt(input.cut);
  if (input.cut <= 0) return false;
  if (before < 0xd800 || before > 0xdbff) return false;
  return after >= 0xdc00 && after <= 0xdfff;
}

function truncateIn(input: { text: string; maxUnits: number }): string {
  const safe = replaceIn({ text: input.text });
  if (!Number.isFinite(input.maxUnits)) return safe;
  const limit = Math.max(0, Math.floor(input.maxUnits));
  if (safe.length <= limit) return safe;
  const cut = splitsSurrogateAt({ text: safe, cut: limit }) ? limit - 1 : limit;
  return safe.slice(0, cut);
}

/** Code-unit truncation that never splits a surrogate pair or leaves lone surrogates. */
export function truncateWellFormed(text: string, maxUnits: number): string {
  return truncateIn({ text: typeof text === "string" ? text : "", maxUnits });
}

function redactSecrets(input: { text: string; secrets?: readonly string[] }): string {
  let text = input.text;
  for (const secret of input.secrets ?? []) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    text = text.split(secret).join("***");
  }
  return text;
}

function redactTokenPatterns(input: { text: string }): string {
  return input.text
    .replace(/QQBot\s+\S+/gi, "QQBot ***")
    .replace(/[A-Za-z0-9+/]{80,}={0,2}/g, "[redacted]");
}

function stripForSummary(input: { text: string }): string {
  return input.text.replace(/\r\n?/g, "\n").replace(CONTROL_FREE_RE, "").replace(SURROGATE_RE, replaceLoneSurrogate);
}

/**
 * Sanitize an error/log summary: redact known secrets, bearer/QQBot tokens and
 * long base64 blobs, strip control characters and truncate on Unicode bounds.
 */
export function sanitizeSummary(input: { text: string; secrets?: readonly string[]; limit?: number }): string {
  const limit = typeof input.limit === "number" && input.limit > 0 ? input.limit : 300;
  const source = typeof input.text === "string" ? input.text : "";
  if (source.length === 0) return "(empty)";
  const redacted = redactTokenPatterns({ text: redactSecrets({ text: source, ...(input.secrets === undefined ? {} : { secrets: input.secrets }) }) });
  const clean = stripForSummary({ text: redacted });
  const safe = truncateIn({ text: clean, maxUnits: limit });
  return clean.length > limit ? `${safe}...` : safe;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64Triplet(input: { a: number; b: number; c: number; hasB: boolean; hasC: boolean }): string {
  const first = BASE64_ALPHABET[input.a >> 2];
  const second = BASE64_ALPHABET[((input.a & 0x03) << 4) | (input.b >> 4)];
  const third = input.hasB ? BASE64_ALPHABET[((input.b & 0x0f) << 2) | (input.c >> 6)] : "=";
  const fourth = input.hasC ? BASE64_ALPHABET[input.c & 0x3f] : "=";
  return `${first}${second}${third}${fourth}`;
}

/** Pure-JS standard base64 encoder (chunked, no spread/stack limits). */
export function base64Encode(input: { bytes: Uint8Array }): string {
  const bytes = input.bytes;
  if (!(bytes instanceof Uint8Array)) return "";
  if (bytes.length === 0) return "";
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const hasB = index + 1 < bytes.length;
    const hasC = index + 2 < bytes.length;
    const b = hasB ? bytes[index + 1]! : 0;
    const c = hasC ? bytes[index + 2]! : 0;
    out += base64Triplet({ a: bytes[index]!, b, c, hasB, hasC });
  }
  return out;
}

function fallbackHashHex(input: { bytes: Uint8Array }): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < input.bytes.length; index += 1) {
    const byte = input.bytes[index]!;
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (byte + index), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

interface SubtleCryptoLike {
  digest?: (algorithm: string, data: Uint8Array) => Promise<ArrayBuffer>;
}

function subtleCrypto(): SubtleCryptoLike | undefined {
  const crypto = (globalThis as { crypto?: { subtle?: SubtleCryptoLike } }).crypto;
  return crypto?.subtle;
}

function hexOf(input: { buffer: ArrayBuffer }): string {
  return [...new Uint8Array(input.buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digestSha256(input: { bytes: Uint8Array }): Promise<string | undefined> {
  const subtle = subtleCrypto();
  const digest = subtle?.digest;
  if (typeof digest !== "function") return undefined;
  try {
    const buffer = await digest.call(subtle, "SHA-256", input.bytes);
    return hexOf({ buffer });
  } catch {
    return undefined;
  }
}

/** Content hash used for upload cache keys (WebCrypto SHA-256 when available). */
export async function sha256Hex(input: { bytes: Uint8Array }): Promise<string> {
  const digest = await digestSha256({ bytes: input.bytes });
  return digest ?? fallbackHashHex({ bytes: input.bytes });
}
