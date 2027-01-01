// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official outbound sender (043).
 *
 * Face outbound has a unique path: one `msg_type:2` markdown message whose
 * `markdown.content` inlines every system face as an inline QFace image
 * (default 20px, configurable 8–32) next to the reply text. Text-only
 * replies stay plain `msg_type:0`. There is no media upload, no local face
 * asset, no download and no automatic degradation: a failed markdown send is
 * a normal send failure (readable, redacted error, reservation released, no
 * retry, no stripped resend, no silent success). One passive reply message
 * consumes exactly one `msg_id`/`msg_seq` slot from the injected tracker
 * (shared group quota per 041); when no slot is available the send is
 * proactive (quota semantics, not degradation).
 */
import type { Message } from "@roost/sdk";
import { renderFaceSegmentText } from "@roost/face-markup";
import {
  DEFAULT_QQ_FACE_IMAGE_SIZE,
  buildQQMarkdownPayloadDetailed,
  normalizeFaceImageSize,
  planFaceOutbound,
  sanitizeSummary,
  truncateWellFormed,
  type QQMarkdownPayload,
} from "@roost/qq-face";
import type { QQMessagePayload, QQMessageReceipt } from "./openapi.js";

export interface QQPassiveReservation {
  msgId: string;
  msgSeq: number;
  commit(): void;
  release(): void;
}

export interface QQReplyTrackerLike {
  reserveAutoReply(input: { groupId: string }): QQPassiveReservation | undefined;
  /** Returns undefined when untracked/expired/exhausted; the caller sends proactively. */
  reserveExplicitReply(input: { groupId: string; msgId: string }): QQPassiveReservation | undefined;
}

export interface QQMessageApiLike {
  sendGroupMessage(groupOpenid: string, payload: QQMessagePayload): Promise<QQMessageReceipt>;
  sendPrivateMessage(openid: string, payload: QQMessagePayload): Promise<QQMessageReceipt>;
}

export interface QQOutboundSenderOptions {
  api: QQMessageApiLike;
  tracker?: QQReplyTrackerLike;
  /** `false` switches to the explicit off mode: strip face marks, text only. */
  faceImagesEnabled?: boolean;
  /** Inline face image size in px (integer 8–32; default 20). */
  faceImageSize?: number;
  maxTextLen?: number;
  log?: (...args: unknown[]) => void;
}

export interface QQOutboundSender {
  /**
   * Send one message. The result carries the semantic text that was actually
   * delivered (`content`, 063) when the adapter rendered it — callers should
   * record it so receipt/history never claim unsent tails; adapters without a
   * rendered form return `{ id }` only.
   */
  send(message: Message): Promise<{ id: string; content?: string }>;
  dispose(): void;
}

interface SenderConfig {
  api: QQMessageApiLike;
  tracker: QQReplyTrackerLike | undefined;
  imagesEnabled: boolean;
  faceImageSize: number;
  maxTextLen: number;
  log: (...args: unknown[]) => void;
}

function positive(value: unknown, fallback: number): number {
  if (typeof value !== "number") return fallback;
  if (!Number.isFinite(value)) return fallback;
  return value > 0 ? Math.floor(value) : fallback;
}

function emptyContentError(): Error {
  return new Error("adapter-qq-official: empty content after face sanitization; message not sent");
}

function redactCredentialPatterns(text: string): string {
  return text.replace(/\b(?:tok|token|secret|key|password)[-_:=][^\s"']+/gi, "***");
}

function safeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return redactCredentialPatterns(sanitizeSummary({ text: String(error), limit: 160 }));
  }
  const code = (error as { code?: unknown }).code;
  const detail = redactCredentialPatterns(sanitizeSummary({ text: error.message, limit: 160 }));
  const name = error.name.length > 0 ? error.name : "Error";
  return typeof code === "string" && code.length > 0 ? `${name}(${code}): ${detail}` : `${name}: ${detail}`;
}

interface SegmentContribution {
  text: string;
  replyId?: string;
}

function contributionOf(segment: { type: string; [key: string]: unknown }): SegmentContribution {
  if (segment.type === "reply") {
    if (typeof segment.messageId !== "string") return { text: "" };
    return { text: "", replyId: segment.messageId };
  }
  if (segment.type === "text") return { text: typeof segment.text === "string" ? segment.text : "" };
  if (segment.type === "markdown") return { text: typeof segment.text === "string" ? segment.text : "" };
  if (segment.type === "face") return { text: renderFaceSegmentText(segment) };
  return { text: "" };
}

function collectMessageContent(message: Message): { content: string; explicitMsgId?: string } {
  let content = "";
  let explicitMsgId: string | undefined;
  for (const segment of message.segments ?? []) {
    const part = contributionOf(segment);
    if (part.replyId !== undefined && explicitMsgId === undefined) explicitMsgId = part.replyId;
    content += part.text;
  }
  return explicitMsgId === undefined ? { content } : { content, explicitMsgId };
}

function dispatchTo(input: {
  api: QQMessageApiLike;
  channel: Message["channel"];
  payload: QQMessagePayload;
}): Promise<QQMessageReceipt> {
  if (input.channel.type === "group") return input.api.sendGroupMessage(input.channel.id, input.payload);
  if (input.channel.type === "private") return input.api.sendPrivateMessage(input.channel.id, input.payload);
  return Promise.reject(new Error(`adapter-qq-official: unsupported channel type "${input.channel.type}"`));
}

interface ReservedSlot {
  msgId?: string;
  msgSeq?: number;
  reservation?: QQPassiveReservation;
}

/**
 * Resolve the passive slot for one reply message. Group explicit replies use
 * the tracker's shared per-msg_id quota; group automatic replies use the
 * auto quota; an unavailable slot means the send is proactive. Private keeps
 * the legacy explicit `msg_id` passthrough.
 */
function reserveReplySlot(input: {
  channel: Message["channel"];
  explicitMsgId: string | undefined;
  tracker: QQReplyTrackerLike | undefined;
}): ReservedSlot {
  if (input.channel.type !== "group") {
    return input.explicitMsgId === undefined ? {} : { msgId: input.explicitMsgId };
  }
  if (!input.tracker) return {};
  if (input.explicitMsgId !== undefined) {
    const reservation = input.tracker.reserveExplicitReply({ groupId: input.channel.id, msgId: input.explicitMsgId });
    if (!reservation) return {};
    return { msgId: reservation.msgId, msgSeq: reservation.msgSeq, reservation };
  }
  const reservation = input.tracker.reserveAutoReply({ groupId: input.channel.id });
  if (!reservation) return {};
  return { msgId: reservation.msgId, msgSeq: reservation.msgSeq, reservation };
}

function hasFaceSegments(segments: ReturnType<typeof planFaceOutbound>): boolean {
  return segments.some((segment) => segment.kind === "face");
}

/** Stripped plain text (face marks removed) for the plain `msg_type:0` path. */
function strippedText(segments: ReturnType<typeof planFaceOutbound>): string {
  return segments
    .filter((segment) => segment.kind === "text")
    .map((segment) => segment.text)
    .join("");
}

async function dispatchCommitted(input: {
  message: Message;
  payload: QQMessagePayload;
  slot: ReservedSlot;
  config: SenderConfig;
}): Promise<{ ok: true; receipt: QQMessageReceipt } | { ok: false; error: unknown }> {
  try {
    const receipt = await dispatchTo({ api: input.config.api, channel: input.message.channel, payload: input.payload });
    input.slot.reservation?.commit();
    return { ok: true, receipt };
  } catch (error) {
    input.slot.reservation?.release();
    return { ok: false, error };
  }
}

async function sendSingleMessage(input: {
  message: Message;
  payload: QQMessagePayload;
  explicitMsgId: string | undefined;
  config: SenderConfig;
  /** Semantic text actually delivered; reported to the caller when defined. */
  deliveredText?: string;
}): Promise<{ id: string; content?: string }> {
  const slot = reserveReplySlot({
    channel: input.message.channel,
    explicitMsgId: input.explicitMsgId,
    tracker: input.config.tracker,
  });
  if (slot.msgId !== undefined) input.payload.msg_id = slot.msgId;
  if (slot.msgSeq !== undefined) input.payload.msg_seq = slot.msgSeq;
  const outcome = await dispatchCommitted({ message: input.message, payload: input.payload, slot, config: input.config });
  if (!outcome.ok) {
    input.config.log("adapter-qq-official: message send failed", safeError(outcome.error));
    throw outcome.error;
  }
  const id = typeof outcome.receipt.id === "string" ? outcome.receipt.id : "";
  return input.deliveredText === undefined ? { id } : { id, content: input.deliveredText };
}

async function sendTextMessage(input: {
  message: Message;
  content: string;
  explicitMsgId: string | undefined;
  config: SenderConfig;
}): Promise<{ id: string }> {
  const bounded = truncateWellFormed(input.content, input.config.maxTextLen);
  if (bounded.trim().length === 0) throw emptyContentError();
  return sendSingleMessage({
    message: input.message,
    payload: { content: bounded, msg_type: 0 },
    explicitMsgId: input.explicitMsgId,
    config: input.config,
  });
}

async function sendMarkdownMessage(input: {
  message: Message;
  content: string;
  explicitMsgId: string | undefined;
  config: SenderConfig;
}): Promise<{ id: string; content?: string }> {
  let payload: QQMarkdownPayload;
  let deliveredText: string;
  try {
    const built = buildQQMarkdownPayloadDetailed({
      text: input.content,
      sizePx: input.config.faceImageSize,
      maxTextLen: input.config.maxTextLen,
    });
    payload = built.payload;
    deliveredText = built.deliveredText;
  } catch (error) {
    if (error instanceof Error && error.message.includes("empty content")) throw emptyContentError();
    throw error;
  }
  return sendSingleMessage({
    message: input.message,
    payload,
    explicitMsgId: input.explicitMsgId,
    config: input.config,
    deliveredText,
  });
}

function buildConfig(options: QQOutboundSenderOptions): SenderConfig {
  const size = options.faceImageSize === undefined ? DEFAULT_QQ_FACE_IMAGE_SIZE : options.faceImageSize;
  if (typeof size !== "number" || normalizeFaceImageSize(size) === undefined) {
    throw new Error("adapter-qq-official: faceImageSize must be an integer between 8 and 32");
  }
  return {
    api: options.api,
    tracker: options.tracker,
    imagesEnabled: options.faceImagesEnabled !== false,
    faceImageSize: size,
    maxTextLen: positive(options.maxTextLen, 2000),
    log: options.log ?? (() => {}),
  };
}

export function createQQOutboundSender(options: QQOutboundSenderOptions): QQOutboundSender {
  const config = buildConfig(options);
  return {
    async send(message: Message): Promise<{ id: string; content?: string }> {
      const channel = message.channel;
      if (channel.type !== "group" && channel.type !== "private") {
        throw new Error(`adapter-qq-official: unsupported channel type "${channel.type}"`);
      }
      const collected = collectMessageContent(message);
      const segments = planFaceOutbound({ text: collected.content });
      const text = strippedText(segments);
      if (!config.imagesEnabled || !hasFaceSegments(segments)) {
        return sendTextMessage({
          message,
          content: text,
          explicitMsgId: collected.explicitMsgId,
          config,
        });
      }
      return sendMarkdownMessage({
        message,
        content: collected.content,
        explicitMsgId: collected.explicitMsgId,
        config,
      });
    },
    dispose(): void {
      /* no timers or handles held by the sender itself */
    },
  };
}
