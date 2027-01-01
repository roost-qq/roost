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
 * image or an escape: the text budget is consumed segment by segment and the
 * tail (including any image that no longer fits) is dropped.
 */
import type { FaceOutboundSegment, FaceOutboundSegmentFace } from "./planner.js";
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

interface BudgetInput {
  content: string;
  maxLen: number;
}

/** Append budgeted text; undefined signals an exhausted budget (stop). */
function appendBudgetedText(input: BudgetInput & { text: string }): string | undefined {
  const escaped = escapeQQMarkdownText(input.text);
  if (escaped.length === 0) return input.content;
  const remaining = input.maxLen - input.content.length;
  if (remaining <= 0) return undefined;
  return input.content + truncateWellFormed(escaped, remaining);
}

/** Append a whole inline image; undefined signals the image no longer fits. */
function appendBudgetedImage(
  input: BudgetInput & { segment: FaceOutboundSegmentFace; sizePx: number },
): string | undefined {
  const image = renderFaceInlineImage({ faceId: input.segment.faceId, name: input.segment.name, sizePx: input.sizePx });
  if (image === undefined) return input.content;
  if (input.content.length + image.length > input.maxLen) return undefined;
  return input.content + image;
}

/**
 * Render ordered plan segments into one QQ markdown content string under a
 * total length budget. Text is escaped; images are emitted whole; when the
 * budget cannot fit the next piece, the remainder is dropped (never split
 * mid-syntax, never lose already-rendered text).
 */
export function renderQQMarkdownContent(input: QQMarkdownRenderInput): string {
  const sizePx = normalizeFaceImageSize(input.sizePx);
  if (sizePx === undefined) throw new Error("qq-face: invalid face image size");
  const maxLen = Math.max(0, Math.floor(input.maxLen));
  let content = "";
  for (const segment of input.segments) {
    const appended = segment.kind === "text"
      ? appendBudgetedText({ content, maxLen, text: segment.text })
      : appendBudgetedImage({ content, maxLen, segment, sizePx });
    if (appended === undefined) break;
    content = appended;
  }
  return content;
}
