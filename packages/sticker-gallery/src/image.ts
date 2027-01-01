// SPDX-License-Identifier: MPL-2.0
/**
 * Zero-dependency image inspection for the sticker gallery: strict magic-byte
 * sniffing, bounded header dimension parsing (PNG/JPEG/GIF/WebP), and strict
 * in-memory base64 decoding. Every parser is total: malformed or truncated
 * input returns `undefined` and never throws or over-reads.
 */
import { STICKER_MIME_TYPES, type StickerFormat } from "./types.js";

const MAX_DIMENSION = 1_000_000;
const MAX_JPEG_SEGMENTS = 4096;
const BASE64_CORE_RE = /^[A-Za-z0-9+/]*$/;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface Base64Input {
  base64: string;
}

export interface DecodeBase64Input extends Base64Input {
  maxBytes: number;
}

interface MagicSignature {
  format: StickerFormat;
  offset: number;
  bytes: readonly number[];
  extraOffset?: number;
  extraBytes?: readonly number[];
}

const MAGIC_SIGNATURES: readonly MagicSignature[] = [
  { format: "png", offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { format: "jpeg", offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { format: "gif", offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
  { format: "gif", offset: 0, bytes: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
  { format: "webp", offset: 0, bytes: [0x52, 0x49, 0x46, 0x46], extraOffset: 8, extraBytes: [0x57, 0x45, 0x42, 0x50] },
];

const JPEG_STANDALONE = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9]);
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_VALUES = new Map<number, number>(
  [...BASE64_ALPHABET].map((char, index) => [char.charCodeAt(0), index]),
);

function byteMatches(bytes: Uint8Array, offset: number, pattern: readonly number[]): boolean {
  if (offset < 0) return false;
  if (offset + pattern.length > bytes.byteLength) return false;
  for (let index = 0; index < pattern.length; index += 1) {
    if (bytes[offset + index] !== pattern[index]) return false;
  }
  return true;
}

function signatureMatches(bytes: Uint8Array, signature: MagicSignature): boolean {
  if (!byteMatches(bytes, signature.offset, signature.bytes)) return false;
  if (signature.extraBytes === undefined) return true;
  return byteMatches(bytes, signature.extraOffset ?? 0, signature.extraBytes);
}

/** Magic-byte sniffing only; never trusts declared MIME types or extensions. */
export function sniffStickerFormat(bytes: Uint8Array): StickerFormat | undefined {
  if (!(bytes instanceof Uint8Array)) return undefined;
  for (const signature of MAGIC_SIGNATURES) {
    if (signatureMatches(bytes, signature)) return signature.format;
  }
  return undefined;
}

/** Normalizes MIME aliases (`image/jpg` -> `image/jpeg`) and lowercases. */
export function normalizeImageMime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "image/jpg") return "image/jpeg";
  if (normalized.length === 0) return undefined;
  return normalized;
}

class ByteCursor {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private position = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get length(): number {
    return this.bytes.byteLength;
  }

  get remaining(): number {
    return this.bytes.byteLength - this.position;
  }

  private ensure(count: number): boolean {
    if (count < 0) return false;
    if (this.position + count > this.bytes.byteLength) return false;
    return true;
  }

  seek(position: number): boolean {
    if (position < 0) return false;
    if (position > this.bytes.byteLength) return false;
    this.position = position;
    return true;
  }

  skip(count: number): boolean {
    return this.seek(this.position + count);
  }

  readU8(): number | undefined {
    if (!this.ensure(1)) return undefined;
    const value = this.view.getUint8(this.position);
    this.position += 1;
    return value;
  }

  readU16BE(): number | undefined {
    if (!this.ensure(2)) return undefined;
    const value = this.view.getUint16(this.position, false);
    this.position += 2;
    return value;
  }

  readU16LE(): number | undefined {
    if (!this.ensure(2)) return undefined;
    const value = this.view.getUint16(this.position, true);
    this.position += 2;
    return value;
  }

  readU24LE(): number | undefined {
    if (!this.ensure(3)) return undefined;
    const low = this.view.getUint8(this.position);
    const mid = this.view.getUint8(this.position + 1);
    const high = this.view.getUint8(this.position + 2);
    this.position += 3;
    return low | (mid << 8) | (high << 16);
  }

  readU32BE(): number | undefined {
    if (!this.ensure(4)) return undefined;
    const value = this.view.getUint32(this.position, false);
    this.position += 4;
    return value;
  }

  readU32LE(): number | undefined {
    if (!this.ensure(4)) return undefined;
    const value = this.view.getUint32(this.position, true);
    this.position += 4;
    return value;
  }

  readAscii(length: number): string | undefined {
    if (!this.ensure(length)) return undefined;
    let out = "";
    for (let index = 0; index < length; index += 1) out += String.fromCharCode(this.bytes[this.position + index]!);
    this.position += length;
    return out;
  }

  readRaw(length: number): readonly number[] | undefined {
    if (!this.ensure(length)) return undefined;
    const out: number[] = [];
    for (let index = 0; index < length; index += 1) out.push(this.bytes[this.position + index]!);
    this.position += length;
    return out;
  }
}

function isPositiveDimension(value: number): boolean {
  if (!Number.isInteger(value)) return false;
  if (value <= 0) return false;
  if (value > MAX_DIMENSION) return false;
  return true;
}

function makeDimensions(width: number | undefined, height: number | undefined): ImageDimensions | undefined {
  if (width === undefined) return undefined;
  if (height === undefined) return undefined;
  if (!isPositiveDimension(width)) return undefined;
  if (!isPositiveDimension(height)) return undefined;
  return { width, height };
}

function pngDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  const cursor = new ByteCursor(bytes);
  if (!cursor.seek(12)) return undefined;
  if (cursor.readAscii(4) !== "IHDR") return undefined;
  const width = cursor.readU32BE();
  const height = cursor.readU32BE();
  return makeDimensions(width, height);
}

function gifDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  const cursor = new ByteCursor(bytes);
  if (!cursor.seek(6)) return undefined;
  const width = cursor.readU16LE();
  const height = cursor.readU16LE();
  return makeDimensions(width, height);
}

function nextJpegMarker(cursor: ByteCursor): number | undefined {
  let byte = cursor.readU8();
  while (byte === 0xff) byte = cursor.readU8();
  return byte;
}

function readJpegSof(cursor: ByteCursor, length: number): ImageDimensions | undefined {
  if (length < 7) return undefined;
  if (!cursor.skip(1)) return undefined;
  const height = cursor.readU16BE();
  const width = cursor.readU16BE();
  return makeDimensions(width, height);
}

interface JpegSegmentStep {
  ok: boolean;
  dims?: ImageDimensions;
}

function readJpegSegment(cursor: ByteCursor, marker: number, length: number): JpegSegmentStep {
  if (JPEG_SOF.has(marker)) {
    const dims = readJpegSof(cursor, length);
    if (dims === undefined) return { ok: false };
    return { ok: true, dims };
  }
  if (!cursor.skip(length - 2)) return { ok: false };
  return { ok: true };
}

function nextJpegSegment(cursor: ByteCursor): JpegSegmentStep {
  const marker = nextJpegMarker(cursor);
  if (marker === undefined) return { ok: false };
  if (marker === 0xda) return { ok: false };
  if (JPEG_STANDALONE.has(marker)) return { ok: true };
  const length = cursor.readU16BE();
  if (length === undefined) return { ok: false };
  if (length < 2) return { ok: false };
  if (cursor.remaining < length - 2) return { ok: false };
  return readJpegSegment(cursor, marker, length);
}

function jpegDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  const cursor = new ByteCursor(bytes);
  if (!cursor.seek(2)) return undefined;
  for (let guard = 0; guard < MAX_JPEG_SEGMENTS; guard += 1) {
    const step = nextJpegSegment(cursor);
    if (!step.ok) return undefined;
    if (step.dims !== undefined) return step.dims;
  }
  return undefined;
}

function readWebpExtended(cursor: ByteCursor): ImageDimensions | undefined {
  if (!cursor.skip(8)) return undefined;
  const widthMinusOne = cursor.readU24LE();
  const heightMinusOne = cursor.readU24LE();
  if (widthMinusOne === undefined) return undefined;
  if (heightMinusOne === undefined) return undefined;
  return makeDimensions(widthMinusOne + 1, heightMinusOne + 1);
}

function readWebpLossy(cursor: ByteCursor): ImageDimensions | undefined {
  if (!cursor.skip(7)) return undefined;
  const sync = cursor.readRaw(3);
  if (sync === undefined) return undefined;
  if (sync[0] !== 0x9d) return undefined;
  if (sync[1] !== 0x01) return undefined;
  if (sync[2] !== 0x2a) return undefined;
  const rawWidth = cursor.readU16LE();
  const rawHeight = cursor.readU16LE();
  if (rawWidth === undefined) return undefined;
  if (rawHeight === undefined) return undefined;
  return makeDimensions(rawWidth & 0x3fff, rawHeight & 0x3fff);
}

function readWebpLossless(cursor: ByteCursor): ImageDimensions | undefined {
  if (!cursor.skip(4)) return undefined;
  if (cursor.readU8() !== 0x2f) return undefined;
  const packed = cursor.readU32LE();
  if (packed === undefined) return undefined;
  const width = (packed & 0x3fff) + 1;
  const height = ((packed >>> 14) & 0x3fff) + 1;
  return makeDimensions(width, height);
}

const WEBP_CHUNK_READERS = new Map<string, (cursor: ByteCursor) => ImageDimensions | undefined>([
  ["VP8X", readWebpExtended],
  ["VP8 ", readWebpLossy],
  ["VP8L", readWebpLossless],
]);

function webpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  const cursor = new ByteCursor(bytes);
  if (!cursor.seek(12)) return undefined;
  const chunk = cursor.readAscii(4);
  if (chunk === undefined) return undefined;
  const reader = WEBP_CHUNK_READERS.get(chunk);
  if (reader === undefined) return undefined;
  return reader(cursor);
}

const DIMENSION_READERS = new Map<StickerFormat, (bytes: Uint8Array) => ImageDimensions | undefined>([
  ["png", pngDimensions],
  ["jpeg", jpegDimensions],
  ["gif", gifDimensions],
  ["webp", webpDimensions],
]);

/**
 * Reads image dimensions from a bounded header. Callers must sniff the magic
 * bytes first; this function never throws and returns `undefined` for any
 * truncated, malformed or unsupported header.
 */
export function readImageDimensions(input: { format: StickerFormat; bytes: Uint8Array }): ImageDimensions | undefined {
  if (!(input.bytes instanceof Uint8Array)) return undefined;
  const reader = DIMENSION_READERS.get(input.format);
  if (reader === undefined) return undefined;
  try {
    return reader(input.bytes);
  } catch {
    return undefined;
  }
}

/** Combined sniff + dimension parse for an in-memory image payload. */
export function parseStickerImage(bytes: Uint8Array): { format: StickerFormat; mimeType: string; width: number; height: number } | undefined {
  const format = sniffStickerFormat(bytes);
  if (format === undefined) return undefined;
  const dims = readImageDimensions({ format, bytes });
  if (dims === undefined) return undefined;
  return { format, mimeType: STICKER_MIME_TYPES[format], width: dims.width, height: dims.height };
}

/** Extracts `{ mime, base64 }` from a strict base64 data URL; no whitespace allowed. */
export function extractDataUrl(dataUrl: unknown): { mime: string; base64: string } | undefined {
  if (typeof dataUrl !== "string") return undefined;
  if (dataUrl.length > 64 * 1024 * 1024) return undefined;
  const match = /^data:([a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) return undefined;
  return { mime: match[1]!.toLowerCase(), base64: match[2]! };
}

interface Base64Shape {
  core: string;
  padding: number;
  length: number;
}

function parseBase64Shape(input: Base64Input): Base64Shape | undefined {
  const { base64 } = input;
  if (base64.length === 0) return undefined;
  if (base64.length % 4 !== 0) return undefined;
  let padding = 0;
  if (base64.endsWith("==")) padding = 2;
  else if (base64.endsWith("=")) padding = 1;
  const core = base64.slice(0, base64.length - padding);
  if (!BASE64_CORE_RE.test(core)) return undefined;
  return { core, padding, length: (base64.length / 4) * 3 - padding };
}

/** Decoded byte length of a syntactically valid padded base64 string. */
export function base64DecodedLength(input: Base64Input): number | undefined {
  const shape = parseBase64Shape(input);
  if (shape === undefined) return undefined;
  return shape.length;
}

function decodeBase64Groups(padded: string): Uint8Array {
  const codes = Array.from(padded, (char) => BASE64_VALUES.get(char.charCodeAt(0)) ?? 0);
  const out = new Uint8Array((codes.length / 4) * 3);
  let outOffset = 0;
  for (let index = 0; index < codes.length; index += 4) {
    const triple = (codes[index]! << 18) | (codes[index + 1]! << 12) | (codes[index + 2]! << 6) | codes[index + 3]!;
    out[outOffset++] = (triple >>> 16) & 0xff;
    out[outOffset++] = (triple >>> 8) & 0xff;
    out[outOffset++] = triple & 0xff;
  }
  return out;
}

/**
 * Strict base64 decoder bounded by `maxBytes`. Rejects non-canonical
 * characters, misplaced padding, empty payloads and oversized inputs without
 * allocating beyond `maxBytes`.
 */
export function decodeBase64Strict(input: DecodeBase64Input): Uint8Array | undefined {
  const shape = parseBase64Shape(input);
  if (shape === undefined) return undefined;
  if (shape.length > input.maxBytes) return undefined;
  const padded = shape.core + "A".repeat(shape.padding);
  const decoded = decodeBase64Groups(padded);
  return decoded.slice(0, shape.length);
}
