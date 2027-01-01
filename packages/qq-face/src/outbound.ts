// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official outbound payload helpers.
 *
 * The unique face outbound path (043) is a single `msg_type:2` markdown
 * message whose `markdown.content` inlines every face as
 * `![<name> #<N>px #<N>px](<fixed QFace URL>)`; the model never produces
 * markdown/URLs/sizes itself. Plain `msg_type:0` text payloads remain for the
 * explicit `off` mode (face marks stripped, never encoded as `0x14`). There
 * is no media upload, no local face assets and no automatic degradation.
 */
import type { AdapterCapabilities, FaceCodec, Message } from "@roost/sdk";
import { renderFaceSegmentText, stripLegacyFacePlaceholders } from "@roost/face-markup";
import { DEFAULT_QQ_FACE_IMAGE_SIZE, normalizeFaceImageSize } from "./image.js";
import { renderQQMarkdownContentDetailed } from "./markdown.js";
import { qqFaceCodec } from "./codec.js";
import { truncateWellFormed } from "./media-text.js";
import { planFaceOutbound } from "./planner.js";
import { replaceFaceMarkers } from "./tags.js";
import { sanitizeOutboundText } from "./text.js";

export interface QQOutboundPayload {
  content: string;
  msg_type: 0;
  msg_id?: string;
  msg_seq?: number;
}

/** Wire payload for the single markdown face-inline message (`msg_type:2`). */
export interface QQMarkdownPayload {
  msg_type: 2;
  markdown: { content: string };
  msg_id?: string;
  msg_seq?: number;
}

export interface QQOutboundOptions {
  maxTextLen?: number;
  /** Strip face marks (markdown / control-char-unsafe channels). */
  markdownSafe?: boolean;
  /** Face codec; defaults to the QQ codec injected at the adapter boundary. */
  faceCodec?: FaceCodec;
}

export const QQ_OFFICIAL_CAPABILITIES: AdapterCapabilities = {
  markdown: true,
  buttons: false,
  recall: false,
  edit: false,
  mediaUpload: false,
  maxTextLen: 2000,
  rateLimit: 5,
};

function segmentText(segment: { type: string; [key: string]: unknown }): string {
  if (segment.type === "text" || segment.type === "markdown") return typeof segment.text === "string" ? segment.text : "";
  if (segment.type === "face") return renderFaceSegmentText(segment);
  return "";
}

function replyMessageId(segment: { type: string; [key: string]: unknown }): string | undefined {
  if (segment.type !== "reply") return undefined;
  return typeof segment.messageId === "string" ? segment.messageId : undefined;
}

function renderPlainText(input: { content: string; codec: FaceCodec; markdownSafe: boolean }): string {
  const replaced = replaceFaceMarkers({ text: input.content, placeholder: renderFaceSegmentText, malformed: () => "" });
  const cleaned = stripLegacyFacePlaceholders({ text: replaced });
  const rendered = input.markdownSafe ? input.codec.stripFaceMarks(cleaned) : input.codec.renderOutbound(cleaned);
  return sanitizeOutboundText({ text: rendered });
}

function boundText(input: { text: string; maxTextLen: number | undefined }): string {
  if (typeof input.maxTextLen !== "number") return input.text;
  return truncateWellFormed(input.text, input.maxTextLen);
}

/**
 * Build a plain-text `msg_type:0` payload. Canonical `【表情: 名称】` marks are
 * stripped (never encoded as `0x14`); raw `<faceType=...>` tags are converted
 * to canonical display and then stripped; legacy `[face:N]` placeholders and
 * control characters are removed. Structured face segments follow the same
 * path via their rendered display text.
 */
export function toQQPayload(message: Message, options: QQOutboundOptions = {}): QQOutboundPayload {
  const codec = options.faceCodec ?? qqFaceCodec;
  const markdownSafe = options.markdownSafe ?? codec.markdownSafe === true;
  let content = "";
  let msgId: string | undefined;
  for (const segment of message.segments) {
    const replyId = replyMessageId(segment);
    if (replyId !== undefined) {
      msgId ??= replyId;
      continue;
    }
    content += segmentText(segment);
  }
  const bounded = boundText({ text: renderPlainText({ content, codec, markdownSafe }), maxTextLen: options.maxTextLen });
  const payload: QQOutboundPayload = { content: bounded, msg_type: 0 };
  if (msgId !== undefined) payload.msg_id = msgId;
  return payload;
}

function resolveMarkdownSize(sizePx: number | undefined): number {
  const size = normalizeFaceImageSize(sizePx ?? DEFAULT_QQ_FACE_IMAGE_SIZE);
  if (size === undefined) throw new Error("qq-face: face image size must be an integer between 8 and 32");
  return size;
}

function resolveMarkdownBudget(maxTextLen: number | undefined): number {
  if (typeof maxTextLen === "number" && maxTextLen > 0) return Math.floor(maxTextLen);
  return QQ_OFFICIAL_CAPABILITIES.maxTextLen ?? 2000;
}

export interface QQMarkdownPayloadInput {
  text: string;
  sizePx?: number;
  maxTextLen?: number;
  msgId?: string;
  msgSeq?: number;
}

/** Built `msg_type:2` payload plus the semantic text actually delivered (063). */
export interface QQMarkdownPayloadDetailed {
  payload: QQMarkdownPayload;
  deliveredText: string;
}

/**
 * Build the single `msg_type:2` markdown payload and the semantic text that
 * was actually delivered: canonical face marks become inline QFace images at
 * the configured size, all other text is markdown-escaped and sanitized, and
 * the content is cut safely without splitting inline images. Images that no
 * longer fit are skipped and later fitting text keeps rendering; the
 * delivered text mirrors exactly what the wire content renders (no record of
 * unsent tails or skipped faces). Throws when nothing survives sanitization
 * (callers must not send an empty message).
 */
export function buildQQMarkdownPayloadDetailed(input: QQMarkdownPayloadInput): QQMarkdownPayloadDetailed {
  const rendered = renderQQMarkdownContentDetailed({
    segments: planFaceOutbound({ text: input.text }),
    sizePx: resolveMarkdownSize(input.sizePx),
    maxLen: resolveMarkdownBudget(input.maxTextLen),
  });
  if (rendered.content.trim().length === 0) {
    throw new Error("qq-face: empty content after face sanitization; message not sent");
  }
  const payload: QQMarkdownPayload = { msg_type: 2, markdown: { content: rendered.content } };
  if (input.msgId !== undefined) payload.msg_id = input.msgId;
  if (input.msgSeq !== undefined) payload.msg_seq = input.msgSeq;
  return { payload, deliveredText: rendered.deliveredText };
}

/**
 * Build the single `msg_type:2` markdown payload for untrusted model text.
 * Throws when nothing survives sanitization (callers must not send an empty
 * message); see `buildQQMarkdownPayloadDetailed` for the delivered text.
 */
export function buildQQMarkdownPayload(input: QQMarkdownPayloadInput): QQMarkdownPayload {
  return buildQQMarkdownPayloadDetailed(input).payload;
}
