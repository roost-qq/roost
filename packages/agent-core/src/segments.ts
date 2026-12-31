// SPDX-License-Identifier: MPL-2.0
/**
 * Structured segment helpers shared by agent modules: text extraction that
 * ignores non-text segments and renders QQ face segments as a stable text
 * placeholder identical to the adapter outbound rendering.
 */
export const FACE_PLACEHOLDER_FALLBACK = "[face]";
export const FACE_PLACEHOLDER_PREFIX = "[face:";

/** Render a structured `face` segment's `faceType` as `[face:<type>]`. */
export function formatFacePlaceholder(faceType: unknown): string {
  if (typeof faceType === "number" && Number.isFinite(faceType)) return `${FACE_PLACEHOLDER_PREFIX}${faceType}]`;
  if (typeof faceType === "string" && faceType.length > 0) return `${FACE_PLACEHOLDER_PREFIX}${faceType}]`;
  return FACE_PLACEHOLDER_FALLBACK;
}

function segmentToText(segment: unknown): string {
  if (typeof segment !== "object" || segment === null) return "";
  const record = segment as Record<string, unknown>;
  if (record.type === "text" || record.type === "markdown") {
    return typeof record.text === "string" ? record.text : "";
  }
  if (record.type === "face") return formatFacePlaceholder(record.faceType);
  return "";
}

/**
 * Concatenate text/markdown segments, render `face` segments with the shared
 * placeholder, and safely ignore every other segment type.
 */
export function extractSegmentsText(segments: unknown): string {
  if (!Array.isArray(segments)) return "";
  return segments.map(segmentToText).join("");
}
