// SPDX-License-Identifier: MPL-2.0
/**
 * Converts unified messages into QQ official message payloads and declares capabilities.
 */
import type { AdapterCapabilities, Message } from "@roost/sdk";

export interface QQOutboundPayload {
  content: string;
  msg_type: 0;
  msg_id?: string;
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

function segmentText(segment: { type: string; [key: string]: unknown }): string {
  if (segment.type === "text" || segment.type === "markdown") {
    return typeof segment.text === "string" ? segment.text : "";
  }
  return "";
}

function replyMessageId(segment: { type: string; [key: string]: unknown }): string | undefined {
  if (segment.type !== "reply") return undefined;
  return typeof segment.messageId === "string" ? segment.messageId : undefined;
}

function truncate(content: string, maxTextLen: number | undefined): string {
  if (typeof maxTextLen !== "number") return content;
  return content.slice(0, Math.max(0, maxTextLen));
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
  const payload: QQOutboundPayload = { content: truncate(content, options.maxTextLen), msg_type: 0 };
  if (msgId !== undefined) payload.msg_id = msgId;
  return payload;
}
