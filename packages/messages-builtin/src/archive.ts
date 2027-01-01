// SPDX-License-Identifier: MPL-2.0
/**
 * Event-to-archive mapping for inbound (`message.received`) and outbound
 * (`message.delivered`) kernel events. Text is reconstructed from readable segments
 * (text/markdown, canonical face display, 044 attachment placeholders); raw
 * face tags are stripped. Attachments keep metadata and an optional FileRef
 * only — signed URLs, base64 and provider blobs are never persisted.
 */
import { isFileRef, resolveScopeId, type ChatRef } from "@roost/sdk";
import { renderFaceSegmentText } from "@roost/face-markup";
import {
  MESSAGE_ATTACHMENT_MAX_COUNT,
  type MessageAppendInput,
  type MessageAttachmentInput,
  type MessageDirection,
} from "./types.js";
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  return true;
}
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 0) return undefined;
  return value;
}
function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length <= max) return value;
  return value.slice(0, max);
}
function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number") return undefined;
  if (!Number.isSafeInteger(value)) return undefined;
  if (value < 0) return undefined;
  return value;
}
function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number") return undefined;
  if (!Number.isFinite(value)) return undefined;
  return value;
}
function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = nonEmptyString(value);
    if (text !== undefined) return text;
  }
  return undefined;
}
function assignOptional<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value as T[K];
}
function cleanText(text: string): string {
  return text
    .replace(/<faceType\b[^>]*>/gi, "")
    .replace(/\[face(?::\d+)?\]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}
function segmentText(segment: Record<string, unknown>): string | undefined {
  if (segment.type === "face") return renderFaceSegmentText(segment);
  if (typeof segment.text !== "string") return undefined;
  if (segment.type === "text") return segment.text;
  if (segment.type === "markdown") return segment.text;
  return undefined;
}
export function extractReadableText(segments: unknown): string {
  if (!Array.isArray(segments)) return "";
  const parts: string[] = [];
  for (const segment of segments) {
    if (!isRecord(segment)) continue;
    const text = segmentText(segment);
    if (text === undefined) continue;
    parts.push(text);
  }
  return cleanText(parts.join(""));
}
function placeholderFor(kind: string): string {
  if (kind === "image") return "[图片]";
  if (kind === "voice") return "[语音]";
  if (kind === "video") return "[视频]";
  if (kind === "file") return "[文件]";
  return "[附件]";
}
function attachmentFileRef(record: Record<string, unknown>): string | undefined {
  for (const key of ["fileRef", "file_ref", "ref"]) {
    const value = record[key];
    if (isFileRef(value)) return value;
  }
  return undefined;
}
function assignNonEmpty(target: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value === undefined) return;
  if (value.length === 0) return;
  target[key] = value;
}
function normalizeAttachment(raw: unknown): MessageAttachmentInput | undefined {
  if (!isRecord(raw)) return undefined;
  const record: Record<string, unknown> = { kind: boundedString(raw.kind, 32) ?? "other" };
  const fileRef = attachmentFileRef(raw);
  assignOptional(record, "fileRef", fileRef);
  assignNonEmpty(record, "filename", boundedString(raw.filename, 256));
  assignNonEmpty(record, "contentType", boundedString(firstNonEmpty(raw.contentType, raw.content_type), 128));
  assignOptional(record, "size", nonNegInt(raw.size));
  assignOptional(record, "width", nonNegInt(raw.width));
  assignOptional(record, "height", nonNegInt(raw.height));
  return Object.freeze(record as unknown as MessageAttachmentInput);
}
export function normalizeAttachments(raw: unknown): readonly MessageAttachmentInput[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: MessageAttachmentInput[] = [];
  for (const item of raw) {
    if (out.length >= MESSAGE_ATTACHMENT_MAX_COUNT) break;
    const attachment = normalizeAttachment(item);
    if (attachment === undefined) continue;
    out.push(attachment);
  }
  return Object.freeze(out);
}
function replyTargetOf(segments: unknown): string | undefined {
  if (!Array.isArray(segments)) return undefined;
  for (const segment of segments) {
    if (!isRecord(segment)) continue;
    if (segment.type !== "reply") continue;
    const messageId = nonEmptyString(segment.messageId);
    if (messageId !== undefined) return messageId;
  }
  return undefined;
}
function attachmentPlaceholders(attachments: readonly MessageAttachmentInput[]): string {
  return attachments.map((item) => placeholderFor(item.kind)).join(" ");
}
function contentWithPlaceholders(text: string, attachments: readonly MessageAttachmentInput[]): string {
  if (text.length > 0) return text;
  if (attachments.length === 0) return text;
  return attachmentPlaceholders(attachments);
}
function baseInput(input: {
  externalId?: string;
  platform: string;
  botId: string;
  scopeId: string;
  channelType: string;
  senderId: string;
  senderRole?: string;
  direction: MessageDirection;
  content: string;
  createdAt?: number;
  replyTo?: string;
  attachments: readonly MessageAttachmentInput[];
  meta: Record<string, unknown>;
}): MessageAppendInput {
  const out: MessageAppendInput = {
    platform: input.platform,
    botId: input.botId,
    scopeId: input.scopeId,
    channelType: input.channelType,
    senderId: input.senderId,
    direction: input.direction,
    content: input.content,
    meta: input.meta,
  };
  assignOptional(out, "externalId", input.externalId);
  assignOptional(out, "senderRole", input.senderRole);
  assignOptional(out, "createdAt", input.createdAt);
  assignOptional(out, "replyTo", input.replyTo);
  if (input.attachments.length > 0) out.attachments = input.attachments;
  return out;
}
interface InboundBase {
  platform: string;
  botId: string;
  channelId: string;
  channelType: string;
  senderId: string;
  senderRole?: string;
}
interface ChannelFields {
  channelId: string;
  channelType: string;
}
function inboundChannel(raw: Record<string, unknown>): ChannelFields | undefined {
  if (!isRecord(raw.channel)) return undefined;
  const channelId = nonEmptyString(raw.channel.id);
  if (channelId === undefined) return undefined;
  const channelType = nonEmptyString(raw.channel.type);
  if (channelType === undefined) return undefined;
  return { channelId, channelType };
}
function inboundSender(raw: Record<string, unknown>): { senderId: string; senderRole?: string } | undefined {
  if (!isRecord(raw.sender)) return undefined;
  const senderId = nonEmptyString(raw.sender.id);
  if (senderId === undefined) return undefined;
  return { senderId, senderRole: nonEmptyString(raw.sender.role) };
}
function inboundBase(raw: Record<string, unknown>): InboundBase | undefined {
  const platform = nonEmptyString(raw.platform);
  if (platform === undefined) return undefined;
  const botId = nonEmptyString(raw.botId);
  if (botId === undefined) return undefined;
  const channel = inboundChannel(raw);
  if (channel === undefined) return undefined;
  const sender = inboundSender(raw);
  if (sender === undefined) return undefined;
  return { platform, botId, ...channel, ...sender };
}
function containerKindOf(channelType: string): "dm" | "group" | "channel" {
  if (channelType === "private") return "dm";
  if (channelType === "group") return "group";
  return "channel";
}
function inboundScope(raw: Record<string, unknown>, base: InboundBase): string {
  const explicit = nonEmptyString(raw.scopeId);
  if (explicit !== undefined) return explicit;
  const kind = containerKindOf(base.channelType);
  const ref: ChatRef = {
    platform: base.platform,
    botAccount: base.botId,
    container: { kind, id: base.channelId },
    senderId: base.senderId,
  };
  if (kind === "dm") ref.peerId = base.senderId;
  return resolveScopeId(ref);
}
function hasInvalidSegments(raw: Record<string, unknown>): boolean {
  if (raw.segments === undefined) return false;
  return !Array.isArray(raw.segments);
}
/** Map an inbound `message.received` payload; malformed events return undefined. */
export function inboundToAppendInput(raw: unknown): MessageAppendInput | undefined {
  if (!isRecord(raw)) return undefined;
  if (hasInvalidSegments(raw)) return undefined;
  const base = inboundBase(raw);
  if (base === undefined) return undefined;
  const attachments = normalizeAttachments(raw.attachments);
  const content = contentWithPlaceholders(extractReadableText(raw.segments), attachments);
  return baseInput({
    externalId: nonEmptyString(raw.id),
    platform: base.platform,
    botId: base.botId,
    scopeId: inboundScope(raw, base),
    channelType: base.channelType,
    senderId: base.senderId,
    senderRole: base.senderRole,
    direction: "in",
    content,
    createdAt: finiteNumber(raw.timestamp),
    replyTo: replyTargetOf(raw.segments),
    attachments,
    meta: { event: "message.received" },
  });
}
interface OutboundBase {
  platform: string;
  botId: string;
  scopeId: string;
  senderId: string;
}
function outboundBase(raw: Record<string, unknown>): OutboundBase | undefined {
  const platform = nonEmptyString(raw.platform);
  if (platform === undefined) return undefined;
  const botId = nonEmptyString(raw.botId);
  if (botId === undefined) return undefined;
  const scopeId = nonEmptyString(raw.scopeId);
  if (scopeId === undefined) return undefined;
  const senderId = nonEmptyString(raw.senderId);
  if (senderId === undefined) return undefined;
  return { platform, botId, scopeId, senderId };
}
/** Map an outbound `message.delivered` payload; malformed events return undefined. */
export function outboundToAppendInput(raw: unknown): MessageAppendInput | undefined {
  if (!isRecord(raw)) return undefined;
  const base = outboundBase(raw);
  if (base === undefined) return undefined;
  if (typeof raw.content !== "string") return undefined;
  const attachments = normalizeAttachments(raw.attachments);
  const content = contentWithPlaceholders(raw.content, attachments);
  const channelType = firstNonEmpty(raw.channelType) ?? "unknown";
  return baseInput({
    externalId: firstNonEmpty(raw.externalId, raw.messageId),
    platform: base.platform,
    botId: base.botId,
    scopeId: base.scopeId,
    channelType,
    senderId: base.senderId,
    senderRole: nonEmptyString(raw.senderRole),
    direction: "out",
    content,
    createdAt: finiteNumber(raw.timestamp),
    replyTo: nonEmptyString(raw.replyTo),
    attachments,
    meta: { event: "message.delivered" },
  });
}
