// SPDX-License-Identifier: MPL-2.0
/**
 * Converts unified messages into QQ official message payloads and declares
 * capabilities. Canonical `【表情: 名称】` markup encodes as `0x14 + faceId`
 * through the injected QQ face codec; sticker marks, unknown names, legacy
 * `[face:N]` placeholders and residual raw `<faceType=...>` markup are all
 * removed so no placeholder text ever reaches the wire.
 */
import type { AdapterCapabilities, FaceCodec, Message } from "@roost/sdk";
import { renderFaceSegmentText, stripLegacyFacePlaceholders } from "@roost/face-markup";
import { qqFaceCodec } from "@roost/qq-face";
import { replaceFaceMarkers } from "./inbound.js";

export interface QQOutboundPayload {
  content: string;
  msg_type: 0;
  msg_id?: string;
  msg_seq?: number;
}
export interface QQOutboundOptions {
  maxTextLen?: number;
  /** Strip face marks instead of encoding (markdown / control-char-unsafe channels). */
  markdownSafe?: boolean;
  /** Face codec; defaults to the QQ codec injected at the adapter boundary. */
  faceCodec?: FaceCodec;
}

/** First-stage capability declaration; recall stays false until a recall API exists. */
export const QQ_OFFICIAL_CAPABILITIES: AdapterCapabilities = {
  markdown: false,
  buttons: false,
  recall: false,
  edit: false,
  mediaUpload: false,
  maxTextLen: 2000,
  rateLimit: 5,
};

function isHighSurrogate(code: number): boolean { return code >= 0xd800 && code <= 0xdbff; }
function isLowSurrogate(code: number): boolean { return code >= 0xdc00 && code <= 0xdfff; }

/** Replace lone UTF-16 surrogates with U+FFFD without touching valid pairs. */
export function replaceLoneSurrogates(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isHighSurrogate(code) && isLowSurrogate(text.charCodeAt(index + 1))) {
      out += text.slice(index, index + 2);
      index += 1;
    } else if (isHighSurrogate(code) || isLowSurrogate(code)) {
      out += "\uFFFD";
    } else {
      out += text[index];
    }
  }
  return out;
}

function splitsSurrogateAt(input: { text: string; cut: number }): boolean {
  return input.cut > 0
    && isHighSurrogate(input.text.charCodeAt(input.cut - 1))
    && isLowSurrogate(input.text.charCodeAt(input.cut));
}

/** Code-unit truncation that never splits a surrogate pair or leaves lone surrogates. */
export function truncateWellFormed(text: string, maxUnits: number): string {
  const safe = replaceLoneSurrogates(text);
  if (!Number.isFinite(maxUnits)) return safe;
  const limit = Math.max(0, Math.floor(maxUnits));
  if (safe.length <= limit) return safe;
  const cut = splitsSurrogateAt({ text: safe, cut: limit }) ? limit - 1 : limit;
  return safe.slice(0, cut);
}

const FACE_ENCODE_PREFIX = 0x14;

function segmentText(segment: { type: string; [key: string]: unknown }): string {
  if (segment.type === "text" || segment.type === "markdown") return typeof segment.text === "string" ? segment.text : "";
  if (segment.type === "face") return renderFaceSegmentText(segment);
  return "";
}

function replyMessageId(segment: { type: string; [key: string]: unknown }): string | undefined {
  if (segment.type !== "reply") return undefined;
  return typeof segment.messageId === "string" ? segment.messageId : undefined;
}

function sanitizeContent(input: { content: string; codec: FaceCodec; markdownSafe: boolean }): string {
  const replaced = replaceFaceMarkers({ text: input.content, placeholder: renderFaceSegmentText, malformed: () => "" });
  const cleaned = stripLegacyFacePlaceholders({ text: replaced });
  return input.markdownSafe ? input.codec.stripFaceMarks(cleaned) : input.codec.renderOutbound(cleaned);
}

function truncate(content: string, maxTextLen: number | undefined): string {
  const safe = typeof maxTextLen === "number" ? truncateWellFormed(content, maxTextLen) : replaceLoneSurrogates(content);
  if (safe.length > 0 && safe.charCodeAt(safe.length - 1) === FACE_ENCODE_PREFIX) return safe.slice(0, -1);
  return safe;
}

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
  const payload: QQOutboundPayload = {
    content: truncate(sanitizeContent({ content, codec, markdownSafe }), options.maxTextLen),
    msg_type: 0,
  };
  if (msgId !== undefined) payload.msg_id = msgId;
  return payload;
}
