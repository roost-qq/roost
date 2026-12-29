// SPDX-License-Identifier: MPL-2.0
/**
 * Normalizes QQ official gateway dispatch events into the unified Message model.
 */
import type { Message } from "@roost/sdk";

export interface InboundContext {
  appId: string;
  now?: () => number;
}

const PLATFORM = "qq-official";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function resolveTimestamp(value: unknown, fallback: () => number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback();
}

function buildMessage(
  data: Record<string, unknown>,
  channelId: string,
  senderId: string,
  channelType: "group" | "private",
  ctx: InboundContext,
): Message {
  const author = asRecord(data.author);
  const now = ctx.now ?? Date.now;
  const resolvedSender = senderId || asString(author.member_openid) || asString(author.user_openid);
  return {
    id: asString(data.id),
    platform: PLATFORM,
    botId: ctx.appId,
    channel: { id: channelId, type: channelType },
    sender: { id: resolvedSender },
    segments: [{ type: "text", text: asString(data.content) }],
    timestamp: resolveTimestamp(data.timestamp, now),
  };
}

export function normalizeDispatch(event: string, data: unknown, ctx: InboundContext): Message | null {
  const payload = asRecord(data);
  const author = asRecord(payload.author);
  if (event === "GROUP_AT_MESSAGE_CREATE") {
    return buildMessage(payload, asString(payload.group_openid), asString(author.member_openid), "group", ctx);
  }
  if (event === "C2C_MESSAGE_CREATE") {
    const openid = asString(author.user_openid);
    return buildMessage(payload, openid, openid, "private", ctx);
  }
  return null;
}
