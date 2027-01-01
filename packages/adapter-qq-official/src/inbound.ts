// SPDX-License-Identifier: MPL-2.0
/**
 * Normalizes QQ official gateway dispatch events into the unified Message model.
 * Raw `<faceType=...>` tag parsing and normalization live in `@roost/qq-face`
 * (shared with outbound sanitization) and are re-exported here for the
 * adapter boundary. Task 044: official event `attachments[]` are normalized
 * by `@roost/qq-media` (re-exported here for API compatibility) into
 * `MessageAttachment` metadata with security-validated https URLs only;
 * pure-attachment messages (empty content) gain text placeholder segments so
 * they are never dropped as empty. Downloads happen later, lazily, through
 * `attachments.resolve@1`.
 */
import type { Message, NormalizedFaceSegment } from "@roost/sdk";
import { parseContentSegments, replaceFaceMarkers } from "@roost/qq-face";
import { attachmentPlaceholder, parseAttachments } from "@roost/qq-media";

export { parseContentSegments, replaceFaceMarkers };
export {
  ATTACHMENT_MAX_COUNT,
  DEFAULT_ATTACHMENT_HOSTS,
  attachmentPlaceholder,
  parseAttachments,
  sanitizeAttachmentFilename,
  validateAttachmentUrl,
  type ParseAttachmentsInput,
} from "@roost/qq-media";
export interface InboundContext {
  appId: string;
  now?: () => number;
  /** Extra allowed attachment URL hosts (defaults merged, lowercased). */
  attachmentHostAllowlist?: readonly string[];
}
export type FaceSegment = NormalizedFaceSegment;

const PLATFORM = "qq-official";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function numericTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
function resolveTimestamp(value: unknown, fallback: () => number): number {
  return numericTimestamp(value) ?? fallback();
}

function buildMessage(input: {
  data: Record<string, unknown>;
  channelId: string;
  senderId: string;
  channelType: "group" | "private";
  ctx: InboundContext;
}): Message {
  const author = asRecord(input.data.author);
  const now = input.ctx.now ?? Date.now;
  const resolvedSender =
    input.senderId || asString(author.member_openid) || asString(author.user_openid);
  const segments = parseContentSegments(asString(input.data.content));
  const attachments = parseAttachments({ list: input.data.attachments, extraHosts: input.ctx.attachmentHostAllowlist });
  // Pure-attachment messages (empty content) must still be a valid,
  // triggerable Message: append one text placeholder segment per attachment
  // so the agent's text extraction is never empty. Content-carrying messages
  // keep their text first; placeholders follow as a separate segment.
  if (attachments.length > 0) {
    segments.push({ type: "text", text: attachments.map(attachmentPlaceholder).join(" ") });
  }
  return {
    id: asString(input.data.id),
    platform: PLATFORM,
    botId: input.ctx.appId,
    channel: { id: input.channelId, type: input.channelType },
    sender: { id: resolvedSender },
    segments,
    timestamp: resolveTimestamp(input.data.timestamp, now),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}
export function normalizeDispatch(event: string, data: unknown, ctx: InboundContext): Message | null {
  const payload = asRecord(data);
  const author = asRecord(payload.author);
  if (event === "GROUP_AT_MESSAGE_CREATE") {
    return buildMessage({
      data: payload,
      channelId: asString(payload.group_openid),
      senderId: asString(author.member_openid),
      channelType: "group",
      ctx,
    });
  }
  if (event === "C2C_MESSAGE_CREATE") {
    const openid = asString(author.user_openid);
    return buildMessage({
      data: payload,
      channelId: openid,
      senderId: openid,
      channelType: "private",
      ctx,
    });
  }
  return null;
}
