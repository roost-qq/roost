// SPDX-License-Identifier: MPL-2.0
/**
 * Normalizes QQ official gateway dispatch events into the unified Message model.
 * Raw `<faceType=...>` tag parsing and normalization live in `@roost/qq-face`
 * (shared with outbound sanitization) and are re-exported here for the
 * adapter boundary.
 */
import type { Message, NormalizedFaceSegment } from "@roost/sdk";
import { parseContentSegments, replaceFaceMarkers } from "@roost/qq-face";

export { parseContentSegments, replaceFaceMarkers };
export interface InboundContext {
  appId: string;
  now?: () => number;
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
  return {
    id: asString(input.data.id),
    platform: PLATFORM,
    botId: input.ctx.appId,
    channel: { id: input.channelId, type: input.channelType },
    sender: { id: resolvedSender },
    segments: parseContentSegments(asString(input.data.content)),
    timestamp: resolveTimestamp(input.data.timestamp, now),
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
