// SPDX-License-Identifier: MPL-2.0
/**
 * Normalizes QQ official gateway dispatch events into the unified Message model
 * and parses QQ `<faceType=...>` markup into structured face segments at the
 * adapter boundary.
 */
import type { Message, NormalizedFaceSegment } from "@roost/sdk";
import { normalizeFaceTag } from "@roost/qq-face";
export interface InboundContext {
  appId: string;
  now?: () => number;
}
export type FaceSegment = NormalizedFaceSegment;
const PLATFORM = "qq-official";
const FACE_OPEN = "<faceType=";
const MAX_FACE_TAG_LENGTH = 1024;
const FACE_TAG_PATTERN = /<faceType=((?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[^<>"'])*)>/g;
const FACE_TOKEN_PATTERN = /(?:[^,"']|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')+/g;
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
function unquoteToken(input: { raw: string }): string | undefined {
  const value = input.raw.trim();
  if (value.length === 0) return "";
  const first = value[0]!;
  if (first !== '"' && first !== "'") return value;
  if (value.length < 2 || value[value.length - 1] !== first) return undefined;
  return value.slice(1, -1).replace(/\\(["'\\])/g, "$1");
}
function parseFaceAttribute(input: { token: string; raw: RawFaceFields }): boolean {
  const separator = input.token.indexOf("=");
  if (separator <= 0) return false;
  const key = input.token.slice(0, separator).trim().toLowerCase();
  const value = unquoteToken({ raw: input.token.slice(separator + 1) });
  if (value === undefined) return false;
  if (key === "faceid") input.raw.faceId = value;
  else if (key === "ext") input.raw.ext = value;
  return true;
}
function parseFaceType(input: { raw: string }): number | string | undefined {
  const rawType = unquoteToken({ raw: input.raw });
  if (rawType === undefined || rawType.length === 0) return undefined;
  const numeric = /^\d+$/.test(rawType) ? Number(rawType) : Number.NaN;
  return Number.isSafeInteger(numeric) ? numeric : rawType;
}
interface RawFaceFields {
  faceType: number | string;
  faceId?: string;
  ext?: string;
}
function parseFaceAttributes(input: { tokens: string[]; raw: RawFaceFields }): boolean {
  for (const token of input.tokens) {
    const trimmed = token.trim();
    if (trimmed.length === 0) continue;
    if (!parseFaceAttribute({ token: trimmed, raw: input.raw })) return false;
  }
  return true;
}
function parseFaceBody(input: { body: string }): FaceSegment | undefined {
  const tokens = input.body.match(FACE_TOKEN_PATTERN) ?? [];
  if (tokens.length === 0) return undefined;
  const faceType = parseFaceType({ raw: tokens[0]! });
  if (faceType === undefined) return undefined;
  const raw: RawFaceFields = { faceType };
  return parseFaceAttributes({ tokens: tokens.slice(1), raw }) ? normalizeFaceTag(raw) : undefined;
}
function parseFaceMatch(match: RegExpExecArray): FaceSegment | undefined {
  if (match[0].length > MAX_FACE_TAG_LENGTH) return undefined;
  return parseFaceBody({ body: match[1] ?? "" });
}
/** Parse inbound QQ content into ordered text/face segments; malformed markup stays as text. */
export function parseContentSegments(content: string): Message["segments"] {
  if (typeof content !== "string" || content.length === 0) return [{ type: "text", text: "" }];
  const segments: Message["segments"] = [];
  let text = "";
  let last = 0;
  const pushText = (): void => {
    if (text.length === 0) return;
    segments.push({ type: "text", text });
    text = "";
  };
  FACE_TAG_PATTERN.lastIndex = 0;
  let match = FACE_TAG_PATTERN.exec(content);
  while (match) {
    const segment = parseFaceMatch(match);
    if (segment) {
      text += content.slice(last, match.index);
      pushText();
      segments.push(segment);
      last = match.index + match[0].length;
    }
    match = FACE_TAG_PATTERN.exec(content);
  }
  text += content.slice(last);
  pushText();
  if (segments.length === 0) segments.push({ type: "text", text: "" });
  return segments;
}
function stripMalformed(input: { text: string; malformed: () => string }): string {
  return input.text.includes(FACE_OPEN) ? input.text.split(FACE_OPEN).join(input.malformed()) : input.text;
}
/**
 * Replace every raw `<faceType=...>` marker (including malformed prefixes) in
 * outbound text so raw markup never reaches the platform payload. Parsed tags
 * are handed to `placeholder` (rendered canonically); malformed prefixes are
 * handed to `malformed` (dropped by the current pipeline).
 */
export function replaceFaceMarkers(input: {
  text: string;
  placeholder: (segment: FaceSegment) => string;
  malformed: () => string;
}): string {
  const text = input.text;
  if (typeof text !== "string" || text.length === 0) return "";
  let out = "";
  let last = 0;
  FACE_TAG_PATTERN.lastIndex = 0;
  let match = FACE_TAG_PATTERN.exec(text);
  while (match) {
    out += stripMalformed({ text: text.slice(last, match.index), malformed: input.malformed });
    const segment = parseFaceMatch(match);
    out += segment ? input.placeholder(segment) : input.malformed();
    last = match.index + match[0].length;
    match = FACE_TAG_PATTERN.exec(text);
  }
  out += stripMalformed({ text: text.slice(last), malformed: input.malformed });
  return out;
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
