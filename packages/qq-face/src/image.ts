// SPDX-License-Identifier: MPL-2.0
/**
 * QQ face image mapping helpers: deterministic QFace URL and numeric file
 * names. Pictures belong to Tencent and are fetched on demand by
 * `@roost/qq-media`; no binaries are bundled with Roost.
 */

/** Hosts allowed for face image downloads (https only, no arbitrary hosts). */
export const QQ_FACE_IMAGE_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "koishi.js.org",
  "qzonestyle.gtimg.cn",
]);

/** Highest accepted protocol faceId for image mapping (observed table max is 498). */
export const QQ_FACE_IMAGE_MAX_ID = 9999;

function readFaceId(input: unknown): number | undefined {
  if (typeof input === "number") return input;
  if (input === null) return undefined;
  if (typeof input !== "object") return undefined;
  const faceId = (input as { faceId?: unknown }).faceId;
  return typeof faceId === "number" ? faceId : undefined;
}

function validFaceId(faceId: number | undefined): faceId is number {
  if (faceId === undefined) return false;
  if (!Number.isSafeInteger(faceId)) return false;
  if (faceId < 0) return false;
  return faceId <= QQ_FACE_IMAGE_MAX_ID;
}

/**
 * Deterministic QFace image URL for a protocol faceId (`emojiId == faceId`).
 * Accepts `{ faceId }` or a bare number; undefined for invalid ids.
 */
export function faceImageUrl(input: { faceId: number } | number): string | undefined {
  const faceId = readFaceId(input);
  if (!validFaceId(faceId)) return undefined;
  return `https://koishi.js.org/QFace/assets/qq_emoji/${faceId}/png/${faceId}.png`;
}

function extensionFor(input: unknown): string {
  if (input === null) return "png";
  if (typeof input !== "object") return "png";
  return (input as { mime?: unknown }).mime === "image/jpeg" ? "jpg" : "png";
}

/**
 * Local/cache file name convention for a face image: `<faceId>.png` (or
 * `<faceId>.jpg` for JPEG payloads). Numeric-only, so path traversal is
 * impossible by construction.
 */
export function faceImageFileName(input: { faceId: number; mime?: string } | number): string | undefined {
  const faceId = readFaceId(input);
  if (!validFaceId(faceId)) return undefined;
  return `${faceId}.${extensionFor(input)}`;
}
