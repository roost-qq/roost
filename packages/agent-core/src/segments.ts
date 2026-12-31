// SPDX-License-Identifier: MPL-2.0
/**
 * Structured segment helpers shared by agent modules: text extraction that
 * ignores non-text segments and renders face segments through the
 * platform-neutral canonical markup (never legacy `[face:<type>]` text).
 */
import { renderFaceSegmentText } from "@roost/face-markup";

function segmentToText(segment: unknown): string {
  if (typeof segment !== "object" || segment === null) return "";
  const record = segment as Record<string, unknown>;
  if (record.type === "text" || record.type === "markdown") {
    return typeof record.text === "string" ? record.text : "";
  }
  if (record.type === "face") return renderFaceSegmentText(record);
  return "";
}

/**
 * Concatenate text/markdown segments, render `face` segments as canonical
 * `【表情: 名称】` / `[表情包: 名称]` markup (or a safe `[表情]` fallback), and
 * safely ignore every other segment type.
 */
export function extractSegmentsText(segments: unknown): string {
  if (!Array.isArray(segments)) return "";
  return segments.map(segmentToText).join("");
}
