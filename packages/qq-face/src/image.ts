// SPDX-License-Identifier: MPL-2.0
/**
 * QQ face image direct-link helpers: deterministic QFace URL for a protocol
 * faceId and the inline image size configuration. No image bytes are ever
 * fetched, cached or bundled at runtime; the QQ platform downloads the public
 * URL itself when rendering the markdown message (043).
 */

/** Default inline face image size in px (owner-mandated 20px, 2027-01-01 live test). */
export const DEFAULT_QQ_FACE_IMAGE_SIZE = 20;

/** Accepted range for the inline face image size (`ROOST_QQ_FACE_IMAGE_SIZE`). */
export const QQ_FACE_IMAGE_SIZE_MIN = 8;
export const QQ_FACE_IMAGE_SIZE_MAX = 32;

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

function toNumeric(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/**
 * Normalize the inline face image size: integer within `[MIN, MAX]`.
 * Accepts a number or a decimal digit string; anything else (float, out of
 * range, non-numeric) yields undefined so callers can fail-closed. `"002"`
 * parses as 2 and is rejected as below range.
 */
export function normalizeFaceImageSize(value: unknown): number | undefined {
  const numeric = toNumeric(value);
  if (numeric === undefined) return undefined;
  if (!Number.isSafeInteger(numeric)) return undefined;
  if (numeric < QQ_FACE_IMAGE_SIZE_MIN || numeric > QQ_FACE_IMAGE_SIZE_MAX) return undefined;
  return numeric;
}
