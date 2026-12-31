// SPDX-License-Identifier: MPL-2.0
/**
 * Converts unified messages into QQ official message payloads and declares
 * capabilities. Structured `face` segments render as `[face:<type>]`; any
 * residual raw `<faceType=...>` markup is normalized before sending.
 */
import type { AdapterCapabilities, Message } from "@roost/sdk";
import { replaceFaceMarkers } from "./inbound.js";

export interface QQOutboundPayload {
  content: string;
  msg_type: 0;
  msg_id?: string;
  msg_seq?: number;
}

export interface QQOutboundOptions {
  maxTextLen?: number;
}

/** First-stage capability declaration; update as media, markdown and buttons land. */
export const QQ_OFFICIAL_CAPABILITIES: AdapterCapabilities = {
  markdown: false,
  buttons: false,
  recall: true,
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

function formatFacePlaceholder(faceType: unknown): string {
  const valid = (typeof faceType === "number" && Number.isFinite(faceType)) || (typeof faceType === "string" && faceType.length > 0);
  return valid ? `[face:${faceType}]` : "[face]";
}

function segmentText(segment: { type: string; [key: string]: unknown }): string {
  if (segment.type === "text" || segment.type === "markdown") {
    return typeof segment.text === "string" ? segment.text : "";
  }
  if (segment.type === "face") return formatFacePlaceholder(segment.faceType);
  return "";
}

function replyMessageId(segment: { type: string; [key: string]: unknown }): string | undefined {
  if (segment.type !== "reply") return undefined;
  return typeof segment.messageId === "string" ? segment.messageId : undefined;
}

function sanitizeContent(content: string): string {
  return replaceFaceMarkers({ text: content, placeholder: formatFacePlaceholder, malformed: () => "[face]" });
}

function truncate(content: string, maxTextLen: number | undefined): string {
  return typeof maxTextLen === "number" ? truncateWellFormed(content, maxTextLen) : replaceLoneSurrogates(content);
}

export function toQQPayload(message: Message, options: QQOutboundOptions = {}): QQOutboundPayload {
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
    content: truncate(sanitizeContent(content), options.maxTextLen),
    msg_type: 0,
  };
  if (msgId !== undefined) payload.msg_id = msgId;
  return payload;
}
