// SPDX-License-Identifier: MPL-2.0
/**
 * QQ markdown content rendering for face-inline outbound (043).
 *
 * The model only ever emits canonical `【表情: 名称】` semantic marks; this
 * module deterministically renders the single `msg_type:2` markdown content:
 * text segments are markdown-escaped (fail-closed, fullwidth substitution so
 * no model text can form image/link/HTML syntax), face segments become
 * `![<canonical name> #<N>px #<N>px](<fixed QFace URL>)` built only from the
 * validated faceId and the configured size. Truncation never splits an inline
 * image or an escape: text slices are cut on the escaped form at the budget
 * boundary. An image that no longer fits is skipped whole and rendering
 * continues with the remaining segments, so text that still fits is never
 * lost behind a skipped image (063); `renderQQMarkdownContentDetailed` also
 * reports the semantic text that was actually delivered so receipt/history
 * records can match the real sent content.
 */
import { renderSystemFaceMark } from "@roost/face-markup";
import type { FaceOutboundSegment } from "./planner.js";
import { faceImageUrl, normalizeFaceImageSize } from "./image.js";
import { truncateWellFormed } from "./media-text.js";

/**
 * ASCII markdown-structural characters mapped to fullwidth equivalents. The
 * QQ markdown subset has no backslash escapes, so structural syntax is
 * neutralized by substitution instead of escaping; the rendered characters
 * stay visually recognizable.
 */
const MARKDOWN_ESCAPE_MAP: Record<string, string> = {
  "[": "\uFF3B",
  "]": "\uFF3D",
  "(": "\uFF08",
  ")": "\uFF09",
  "<": "\uFF1C",
  ">": "\uFF1E",
};

const MARKDOWN_ESCAPE_RE = /[\[\]()<>]/g;

function escapeMarkdownChar(char: string): string {
  return MARKDOWN_ESCAPE_MAP[char] ?? char;
}

/**
 * Neutralize markdown-structural ASCII characters (`[` `]` `(` `)` `<` `>`)
 * in untrusted model text so no external image/link/HTML syntax can be
 * formed in the rendered markdown content.
 */
export function escapeQQMarkdownText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return text.replace(MARKDOWN_ESCAPE_RE, escapeMarkdownChar);
}

/** Inline image syntax for one face segment (URL from the fixed QFace host only). */
export function renderFaceInlineImage(input: { faceId: number; name: string; sizePx: number }): string | undefined {
  const sizePx = normalizeFaceImageSize(input.sizePx);
  if (sizePx === undefined) return undefined;
  const url = faceImageUrl({ faceId: input.faceId });
  if (url === undefined) return undefined;
  const alt = escapeQQMarkdownText(input.name);
  return `![${alt} #${sizePx}px #${sizePx}px](${url})`;
}

export interface QQMarkdownRenderInput {
  segments: readonly FaceOutboundSegment[];
  sizePx: number;
  /** Hard budget (code units) for the whole markdown content. */
  maxLen: number;
}

/** Rendered wire content plus the semantic text that was actually delivered. */
export interface QQMarkdownRenderResult {
  /** Wire markdown (`markdown.content`): escaped text and inline images. */
  content: string;
  /**
   * Semantic text actually delivered: exactly the text slices that fit the
   * budget (pre-escape, same cut) plus the canonical mark of every inlined
   * face. Skipped images and text cut by the budget are absent, so
   * receipt/session/archive records can match the real sent content (063).
   */
  deliveredText: string;
}

/** Budgeted text: the escaped wire slice and the matching raw delivered slice. */
interface BudgetedText {
  wire: string;
  delivered: string;
}

/**
 * Budget one text segment: escape, cut at the remaining budget without
 * splitting a surrogate pair, and keep the matching raw slice. Escaping and
 * surrogate repair are 1:1 per code unit, so the wire cut index maps back to
 * the same slice of the unescaped text. Undefined when nothing fits.
 */
function budgetText(input: { text: string; remaining: number }): BudgetedText | undefined {
  const escaped = escapeQQMarkdownText(input.text);
  if (escaped.length === 0 || input.remaining <= 0) return undefined;
  const included = truncateWellFormed(escaped, input.remaining);
  return { wire: included, delivered: truncateWellFormed(input.text, included.length) };
}

/**
 * Render ordered plan segments into one QQ markdown content string under a
 * total length budget, reporting what was actually delivered. Text is
 * escaped; images are emitted whole; an image that no longer fits is skipped
 * (never split, never a stop) and later text that still fits keeps rendering;
 * text beyond the budget is cut on the escaped form without splitting a
 * surrogate pair.
 */
export function renderQQMarkdownContentDetailed(input: QQMarkdownRenderInput): QQMarkdownRenderResult {
  const sizePx = normalizeFaceImageSize(input.sizePx);
  if (sizePx === undefined) throw new Error("qq-face: invalid face image size");
  const maxLen = Math.max(0, Math.floor(input.maxLen));
  let content = "";
  let delivered = "";
  for (const segment of input.segments) {
    const remaining = maxLen - content.length;
    if (segment.kind === "text") {
      const budgeted = budgetText({ text: segment.text, remaining });
      if (budgeted === undefined) continue;
      content += budgeted.wire;
      delivered += budgeted.delivered;
      continue;
    }
    const image = renderFaceInlineImage({ faceId: segment.faceId, name: segment.name, sizePx });
    if (image === undefined || image.length > remaining) continue;
    content += image;
    delivered += renderSystemFaceMark({ name: segment.name });
  }
  return { content, deliveredText: delivered };
}

/**
 * Render ordered plan segments into one QQ markdown content string under a
 * total length budget. Text is escaped; images are emitted whole; an image
 * that no longer fits is skipped and later fitting text keeps rendering
 * (never split mid-syntax, never lose already-rendered or still-fitting text).
 */
export function renderQQMarkdownContent(input: QQMarkdownRenderInput): string {
  return renderQQMarkdownContentDetailed(input).content;
}
