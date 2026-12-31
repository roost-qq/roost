// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official outbound payload helpers: pure-text payload construction (no
 * `0x14` control characters — canonical marks are stripped), ordered
 * text/image part planning under `maxTextLen`/`maxParts`, and payload builders
 * for `msg_type:0` text and `msg_type:7` media messages.
 */
import type { AdapterCapabilities, FaceCodec, Message } from "@roost/sdk";
import { renderFaceSegmentText, stripLegacyFacePlaceholders } from "@roost/face-markup";
import { qqFaceCodec } from "./codec.js";
import { truncateWellFormed } from "./media-text.js";
import { planFaceOutbound, type FaceOutboundSegment, type FaceOutboundSegmentText } from "./planner.js";
import { replaceFaceMarkers } from "./tags.js";
import { sanitizeOutboundText } from "./text.js";

export interface QQOutboundPayload {
  content: string;
  msg_type: 0;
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

/** First-stage capability declaration; media upload is enabled for face images. */
export const QQ_OFFICIAL_CAPABILITIES: AdapterCapabilities = {
  markdown: false,
  buttons: false,
  recall: false,
  edit: false,
  mediaUpload: true,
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

export interface QQOutboundPartText {
  kind: "text";
  content: string;
}

export interface QQOutboundPartFace {
  kind: "face";
  name: string;
  faceId: number;
}

/** Ordered outbound part before face images are resolved/uploaded. */
export type QQOutboundPart = QQOutboundPartText | QQOutboundPartFace;

function normalizeLimit(input: { value: unknown; fallback: number }): number {
  if (typeof input.value !== "number") return input.fallback;
  if (!Number.isFinite(input.value)) return input.fallback;
  return Math.max(0, Math.floor(input.value));
}

function appendPartText(input: { parts: QQOutboundPart[]; text: string }): void {
  if (input.text.trim().length === 0) return;
  const last = input.parts[input.parts.length - 1];
  if (last !== undefined && last.kind === "text") {
    last.content += input.text;
    return;
  }
  input.parts.push({ kind: "text", content: input.text });
}

function takeText(input: { segment: FaceOutboundSegmentText; remaining: number }): { text: string; remaining: number } {
  if (input.remaining <= 0) return { text: "", remaining: input.remaining };
  const text = truncateWellFormed(input.segment.text, input.remaining);
  return { text, remaining: input.remaining - text.length };
}

function isFaceSegment(segment: FaceOutboundSegment): segment is { kind: "face"; name: string; faceId: number } {
  if (segment.kind !== "face") return false;
  return typeof segment.faceId === "number";
}

function mergeSegments(input: { segments: FaceOutboundSegment[]; maxTextLen: number }): QQOutboundPart[] {
  let remaining = input.maxTextLen;
  const parts: QQOutboundPart[] = [];
  for (const segment of input.segments ?? []) {
    if (segment.kind === "text") {
      const taken = takeText({ segment, remaining });
      remaining = taken.remaining;
      appendPartText({ parts, text: taken.text });
      continue;
    }
    if (isFaceSegment(segment)) parts.push({ kind: "face", name: segment.name, faceId: segment.faceId });
  }
  return parts;
}

function capParts(input: { parts: QQOutboundPart[]; maxParts: number }): QQOutboundPart[] {
  if (input.parts.length <= input.maxParts) return input.parts;
  const textParts = input.parts.filter((part) => part.kind === "text");
  if (textParts.length >= input.maxParts) return textParts;
  let faceBudget = input.maxParts - textParts.length;
  const kept: QQOutboundPart[] = [];
  for (const part of input.parts) {
    if (part.kind === "text") {
      kept.push(part);
      continue;
    }
    if (faceBudget > 0) {
      kept.push(part);
      faceBudget -= 1;
    }
  }
  return kept;
}

/**
 * Turn ordered face plan segments into QQ message parts under a text budget
 * and a part cap. Adjacent text merges; whitespace-only text is dropped; when
 * the cap is exceeded, face parts are trimmed from the end while text parts
 * are always preserved (degrade by stripping, never lose body text).
 */
export function planQQOutboundParts(input: {
  segments: FaceOutboundSegment[];
  maxParts?: number;
  maxTextLen?: number;
}): QQOutboundPart[] {
  const maxParts = normalizeLimit({ value: input.maxParts, fallback: 5 });
  if (maxParts <= 0) return [];
  const maxTextLen = normalizeLimit({ value: input.maxTextLen, fallback: 2000 });
  const parts = mergeSegments({ segments: input.segments, maxTextLen });
  return capParts({ parts, maxParts });
}

/** Build a wire payload for one planned part (text `msg_type:0` / image `msg_type:7`). */
export function buildQQPartPayload(input: {
  part: QQOutboundPart;
  fileInfo?: string;
  msgId?: string;
  msgSeq?: number;
}): {
  content: string;
  msg_type: number;
  media?: { file_info: string };
  msg_id?: string;
  msg_seq?: number;
} {
  let payload: { content: string; msg_type: number; media?: { file_info: string }; msg_id?: string; msg_seq?: number };
  if (input.part.kind === "text") {
    payload = { content: input.part.content, msg_type: 0 };
  } else {
    if (typeof input.fileInfo !== "string" || input.fileInfo.length === 0) {
      throw new Error("QQ media payload requires a non-empty file_info");
    }
    payload = { content: " ", msg_type: 7, media: { file_info: input.fileInfo } };
  }
  if (input.msgId !== undefined) payload.msg_id = input.msgId;
  if (input.msgSeq !== undefined) payload.msg_seq = input.msgSeq;
  return payload;
}

/** Convenience: plan text + face segments directly from untrusted text. */
export function planQQOutboundFromText(input: {
  text: string;
  maxParts?: number;
  maxTextLen?: number;
}): QQOutboundPart[] {
  return planQQOutboundParts({
    segments: planFaceOutbound({ text: input.text }),
    ...(input.maxParts === undefined ? {} : { maxParts: input.maxParts }),
    ...(input.maxTextLen === undefined ? {} : { maxTextLen: input.maxTextLen }),
  });
}
