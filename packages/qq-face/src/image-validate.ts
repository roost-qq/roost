// SPDX-License-Identifier: MPL-2.0
/**
 * PNG/JPEG header validation for face images: magic, dimensions, IHDR/SOF
 * structure and byte budget. Rejects SVG/HTML and other disguised payloads.
 */
export type ImageMime = "image/png" | "image/jpeg";

export type ImageValidation =
  | { ok: true; mime: ImageMime; width: number; height: number }
  | { ok: false; reason: string };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const JPEG_STANDALONE = new Set([0xd8, 0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function startsWith(input: { bytes: Uint8Array; magic: number[]; offset: number }): boolean {
  if (input.bytes.length < input.offset + input.magic.length) return false;
  for (let index = 0; index < input.magic.length; index += 1) {
    if (input.bytes[input.offset + index] !== input.magic[index]) return false;
  }
  return true;
}

function readU32BE(input: { bytes: Uint8Array; offset: number }): number {
  const { bytes, offset } = input;
  return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function readU16BE(input: { bytes: Uint8Array; offset: number }): number {
  return (input.bytes[input.offset]! << 8) | input.bytes[input.offset + 1]!;
}

function dimensionResult(input: { mime: ImageMime; width: number; height: number; maxDimension: number }): ImageValidation {
  if (input.width === 0) return { ok: false, reason: "dimension" };
  if (input.height === 0) return { ok: false, reason: "dimension" };
  if (input.width > input.maxDimension) return { ok: false, reason: "dimension" };
  if (input.height > input.maxDimension) return { ok: false, reason: "dimension" };
  return { ok: true, mime: input.mime, width: input.width, height: input.height };
}

function validatePng(bytes: Uint8Array, maxDimension: number): ImageValidation {
  if (bytes.length < 24) return { ok: false, reason: "png-too-short" };
  if (!startsWith({ bytes, magic: PNG_MAGIC, offset: 0 })) return { ok: false, reason: "not-png" };
  if (!startsWith({ bytes, magic: PNG_IHDR, offset: 12 })) return { ok: false, reason: "png-ihdr-missing" };
  return dimensionResult({
    mime: "image/png",
    width: readU32BE({ bytes, offset: 16 }),
    height: readU32BE({ bytes, offset: 20 }),
    maxDimension,
  });
}

type JpegStep =
  | { kind: "next"; offset: number }
  | { kind: "done"; result: ImageValidation };

type MarkerKind = "fill" | "standalone" | "end" | "sof" | "other";

function classifyJpegMarker(marker: number): MarkerKind {
  if (marker === 0xff) return "fill";
  if (JPEG_STANDALONE.has(marker)) return "standalone";
  if (marker === 0xd9 || marker === 0xda) return "end";
  if (JPEG_SOF_MARKERS.has(marker)) return "sof";
  return "other";
}

const JPEG_MISSING: ImageValidation = { ok: false, reason: "jpeg-sof-missing" };

function sofResult(bytes: Uint8Array, offset: number, maxDimension: number): ImageValidation {
  if (offset + 9 > bytes.length) return { ok: false, reason: "jpeg-sof-truncated" };
  return dimensionResult({
    mime: "image/jpeg",
    height: readU16BE({ bytes, offset: offset + 5 }),
    width: readU16BE({ bytes, offset: offset + 7 }),
    maxDimension,
  });
}

function segmentStep(input: {
  kind: MarkerKind;
  bytes: Uint8Array;
  offset: number;
  maxDimension: number;
}): JpegStep {
  if (input.offset + 4 > input.bytes.length) return { kind: "done", result: JPEG_MISSING };
  const segmentLength = readU16BE({ bytes: input.bytes, offset: input.offset + 2 });
  if (segmentLength < 2) return { kind: "done", result: JPEG_MISSING };
  if (input.kind === "sof") {
    return { kind: "done", result: sofResult(input.bytes, input.offset, input.maxDimension) };
  }
  return { kind: "next", offset: input.offset + 2 + segmentLength };
}

function markerStep(input: {
  kind: MarkerKind;
  bytes: Uint8Array;
  offset: number;
  maxDimension: number;
}): JpegStep {
  if (input.kind === "fill") return { kind: "next", offset: input.offset + 1 };
  if (input.kind === "standalone") return { kind: "next", offset: input.offset + 2 };
  return segmentStep(input);
}

function stepJpeg(bytes: Uint8Array, offset: number, maxDimension: number): JpegStep {
  if (offset + 1 >= bytes.length) return { kind: "done", result: JPEG_MISSING };
  if (bytes[offset] !== 0xff) return { kind: "next", offset: offset + 1 };
  const kind = classifyJpegMarker(bytes[offset + 1]!);
  if (kind === "end") return { kind: "done", result: JPEG_MISSING };
  return markerStep({ kind, bytes, offset, maxDimension });
}

function validateJpeg(bytes: Uint8Array, maxDimension: number): ImageValidation {
  if (!startsWith({ bytes, magic: JPEG_MAGIC, offset: 0 })) return { ok: false, reason: "not-jpeg" };
  let offset = 2;
  while (offset + 1 < bytes.length) {
    const step = stepJpeg(bytes, offset, maxDimension);
    if (step.kind === "done") return step.result;
    offset = step.offset;
  }
  return JPEG_MISSING;
}

/** Validate PNG/JPEG magic, dimensions and byte budget; rejects SVG/HTML/others. */
export function validateImageBytes(input: {
  bytes: Uint8Array;
  maxBytes: number;
  maxDimension: number;
}): ImageValidation {
  if (!(input.bytes instanceof Uint8Array)) return { ok: false, reason: "empty" };
  if (input.bytes.length === 0) return { ok: false, reason: "empty" };
  if (input.bytes.length > input.maxBytes) return { ok: false, reason: "too-large" };
  if (startsWith({ bytes: input.bytes, magic: [0x89, 0x50], offset: 0 })) {
    return validatePng(input.bytes, input.maxDimension);
  }
  if (startsWith({ bytes: input.bytes, magic: JPEG_MAGIC, offset: 0 })) {
    return validateJpeg(input.bytes, input.maxDimension);
  }
  return { ok: false, reason: "magic" };
}
