// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official ordered outbound sender: text + face-image parts in document
 * order, shared passive-reply quota/msg_seq via an injected tracker (group
 * automatic and explicit replies consume the same 5-per-msg_id/5-minute quota),
 * and fail-closed degradation (image failures strip the mark and keep the body;
 * quota exhaustion degrades to proactive sends; no empty messages, no retries).
 */
import type { FaceCodec, Message } from "@roost/sdk";
import { renderFaceSegmentText } from "@roost/face-markup";
import {
  buildQQPartPayload,
  faceImageFileName,
  planFaceOutbound,
  planQQOutboundParts,
  qqFaceCodec,
  sanitizeSummary,
  truncateWellFormed,
  type QQOutboundPart,
} from "@roost/qq-face";
import type { FaceImageResolveResult } from "./face-image.js";
import type { QQMessagePayload, QQMessageReceipt } from "./openapi.js";
import type { QQMediaUploadInput, QQMediaUploadResult } from "./upload.js";

export interface QQPassiveReservation {
  msgId: string;
  msgSeq: number;
  commit(): void;
  release(): void;
}

export interface QQReplyTrackerLike {
  availableAutoReplies?(input: { groupId: string }): number;
  /** Shared passive slots left for one specific inbound message (auto + explicit). */
  availableReplies?(input: { groupId: string; msgId: string }): number;
  reserveAutoReply(input: { groupId: string }): QQPassiveReservation | undefined;
  /** Returns undefined when untracked/expired/exhausted; callers degrade to proactive sends. */
  reserveExplicitReply(input: { groupId: string; msgId: string }): QQPassiveReservation | undefined;
}

export interface QQMessageApiLike {
  sendGroupMessage(groupOpenid: string, payload: QQMessagePayload): Promise<QQMessageReceipt>;
  sendPrivateMessage(openid: string, payload: QQMessagePayload): Promise<QQMessageReceipt>;
}

export interface QQFaceImageResolverLike {
  resolve(input: { faceId: number; name?: string }): Promise<FaceImageResolveResult>;
}

export interface QQMediaUploaderLike {
  uploadImage(input: QQMediaUploadInput): Promise<QQMediaUploadResult>;
}

export interface QQOutboundSenderOptions {
  api: QQMessageApiLike;
  tracker?: QQReplyTrackerLike;
  faceImages?: QQFaceImageResolverLike;
  uploader?: QQMediaUploaderLike;
  faceCodec?: FaceCodec;
  markdownSafe?: boolean;
  faceImagesEnabled?: boolean;
  maxTextLen?: number;
  maxParts?: number;
  now?: () => number;
  log?: (...args: unknown[]) => void;
}

export interface QQOutboundSender {
  send(message: Message): Promise<{ id: string }>;
  dispose(): void;
}

interface SenderConfig {
  api: QQMessageApiLike;
  tracker: QQReplyTrackerLike | undefined;
  faceImages: QQFaceImageResolverLike | undefined;
  uploader: QQMediaUploaderLike | undefined;
  markdownSafe: boolean;
  imagesEnabled: boolean;
  maxTextLen: number;
  maxParts: number;
  log: (...args: unknown[]) => void;
}

interface PreparedItem {
  part: QQOutboundPart;
  reservation?: QQPassiveReservation;
  fileInfo?: string;
}

interface FinalPart {
  part: QQOutboundPart;
  fileInfo?: string;
}

interface ReservationOutcome {
  ok: boolean;
  reservations: Array<QQPassiveReservation | undefined>;
}

function positive(value: unknown, fallback: number): number {
  if (typeof value !== "number") return fallback;
  if (!Number.isFinite(value)) return fallback;
  return value > 0 ? Math.floor(value) : fallback;
}

function emptyContentError(): Error {
  return new Error("adapter-qq-official: empty content after face sanitization; message not sent");
}

function safeError(error: unknown): string {
  if (!(error instanceof Error)) return sanitizeSummary({ text: String(error), limit: 160 });
  const code = (error as { code?: unknown }).code;
  const detail = sanitizeSummary({ text: error.message, limit: 160 })
    .replace(/\b(?:tok|token|secret|key|password)[-_:=][^\s"']+/gi, "***");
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

function reserveExplicitSingle(input: {
  groupId: string;
  msgId: string;
  tracker: QQReplyTrackerLike | undefined;
}): { msgId?: string; msgSeq?: number; reservation?: QQPassiveReservation } {
  if (!input.tracker) return { msgId: input.msgId };
  const reservation = input.tracker.reserveExplicitReply({ groupId: input.groupId, msgId: input.msgId });
  if (!reservation) return {};
  return { msgId: reservation.msgId, msgSeq: reservation.msgSeq, reservation };
}

function reserveAutoSingle(input: {
  groupId: string;
  tracker: QQReplyTrackerLike | undefined;
}): { msgId?: string; msgSeq?: number; reservation?: QQPassiveReservation } {
  if (!input.tracker) return {};
  const reservation = input.tracker.reserveAutoReply({ groupId: input.groupId });
  if (!reservation) return {};
  return { msgId: reservation.msgId, msgSeq: reservation.msgSeq, reservation };
}

function singleTextReservation(input: {
  channel: Message["channel"];
  explicitMsgId: string | undefined;
  tracker: QQReplyTrackerLike | undefined;
  proactive: boolean;
}): { msgId?: string; msgSeq?: number; reservation?: QQPassiveReservation } {
  if (input.channel.type !== "group") {
    return input.explicitMsgId === undefined ? {} : { msgId: input.explicitMsgId };
  }
  if (input.explicitMsgId !== undefined) {
    return reserveExplicitSingle({ groupId: input.channel.id, msgId: input.explicitMsgId, tracker: input.tracker });
  }
  if (input.proactive) return {};
  return reserveAutoSingle({ groupId: input.channel.id, tracker: input.tracker });
}

interface SingleReservation {
  msgId?: string;
  msgSeq?: number;
  reservation?: QQPassiveReservation;
}

function buildSinglePayload(input: { content: string; reservation: SingleReservation }): QQMessagePayload {
  const payload: QQMessagePayload = { content: input.content, msg_type: 0 };
  if (input.reservation.msgId !== undefined) payload.msg_id = input.reservation.msgId;
  if (input.reservation.msgSeq !== undefined) payload.msg_seq = input.reservation.msgSeq;
  return payload;
}

async function sendSingleText(input: {
  message: Message;
  content: string;
  explicitMsgId?: string;
  config: SenderConfig;
  proactive?: boolean;
}): Promise<{ id: string }> {
  const bounded = truncateWellFormed(input.content, input.config.maxTextLen);
  if (bounded.trim().length === 0) throw emptyContentError();
  const reservation = singleTextReservation({
    channel: input.message.channel,
    explicitMsgId: input.explicitMsgId,
    tracker: input.config.tracker,
    proactive: input.proactive === true,
  });
  const payload = buildSinglePayload({ content: bounded, reservation });
  try {
    const receipt = await dispatchTo({ api: input.config.api, channel: input.message.channel, payload });
    reservation.reservation?.commit();
    return { id: receiptIdOf(receipt) };
  } catch (error) {
    reservation.reservation?.release();
    throw error;
  }
}

function fallbackText(input: {
  message: Message;
  strippedText: string;
  explicitMsgId?: string;
  config: SenderConfig;
  proactive?: boolean;
}): Promise<{ id: string }> {
  return sendSingleText({
    message: input.message,
    content: input.strippedText,
    ...(input.explicitMsgId === undefined ? {} : { explicitMsgId: input.explicitMsgId }),
    config: input.config,
    ...(input.proactive === true ? { proactive: true } : {}),
  });
}

function canSendImages(config: SenderConfig): boolean {
  if (config.markdownSafe) return false;
  if (!config.imagesEnabled) return false;
  if (!config.faceImages) return false;
  return config.uploader !== undefined;
}

function isAutoGroup(input: {
  channel: Message["channel"];
  explicitMsgId: string | undefined;
  tracker: QQReplyTrackerLike | undefined;
}): boolean {
  if (input.channel.type !== "group") return false;
  if (input.explicitMsgId !== undefined) return false;
  return input.tracker !== undefined;
}

function allowedPartsFor(input: {
  autoGroup: boolean;
  explicitGroup: boolean;
  explicitMsgId: string | undefined;
  channel: Message["channel"];
  tracker: QQReplyTrackerLike | undefined;
  maxParts: number;
}): number {
  if (!input.tracker) return input.maxParts;
  if (input.explicitGroup) {
    // Explicit replies share the passive quota/window with automatic replies.
    if (!input.tracker.availableReplies) return input.maxParts;
    const available = input.tracker.availableReplies({ groupId: input.channel.id, msgId: input.explicitMsgId! });
    return available <= 0 ? 0 : Math.min(input.maxParts, available);
  }
  if (!input.autoGroup) return input.maxParts;
  if (!input.tracker.availableAutoReplies) return input.maxParts;
  const available = input.tracker.availableAutoReplies({ groupId: input.channel.id });
  if (available <= 0) return 0;
  return Math.min(input.maxParts, available);
}

function joinTextSegments(segments: Array<{ kind: string; text?: string }>): string {
  return segments.filter((segment) => segment.kind === "text").map((segment) => segment.text ?? "").join("");
}

function pushMergedText(input: { finalParts: FinalPart[]; content: string }): void {
  const last = input.finalParts[input.finalParts.length - 1];
  if (last !== undefined && last.part.kind === "text") {
    last.part = { kind: "text", content: last.part.content + input.content };
    return;
  }
  input.finalParts.push({ part: { kind: "text", content: input.content } });
}

function resolvedUsable(input: { resolved: FaceImageResolveResult }): { bytes: Uint8Array; mime: NonNullable<FaceImageResolveResult["mime"]> } | undefined {
  if (!input.resolved.ok) return undefined;
  if (input.resolved.bytes === undefined) return undefined;
  if (input.resolved.mime === undefined) return undefined;
  return { bytes: input.resolved.bytes, mime: input.resolved.mime };
}

function fileInfoOf(input: { uploaded: QQMediaUploadResult | undefined }): string | undefined {
  if (!input.uploaded) return undefined;
  if (typeof input.uploaded.file_info !== "string") return undefined;
  return input.uploaded.file_info.length > 0 ? input.uploaded.file_info : undefined;
}

async function uploadResolved(input: {
  resolved: FaceImageResolveResult;
  part: QQOutboundPart & { kind: "face" };
  channel: Message["channel"];
  uploader: QQMediaUploaderLike;
}): Promise<string | undefined> {
  const usable = resolvedUsable({ resolved: input.resolved });
  if (usable === undefined) return undefined;
  const fileName = faceImageFileName({ faceId: input.part.faceId, mime: usable.mime });
  if (fileName === undefined) return undefined;
  const uploaded = await input.uploader.uploadImage({
    scene: input.channel.type === "group" ? "group" : "c2c",
    target: input.channel.id,
    bytes: usable.bytes,
    fileName,
    mime: usable.mime,
  });
  return fileInfoOf({ uploaded });
}

async function resolveFaceFileInfo(input: {
  part: QQOutboundPart & { kind: "face" };
  channel: Message["channel"];
  config: SenderConfig;
}): Promise<string | undefined> {
  try {
    const resolved = await input.config.faceImages!.resolve({ faceId: input.part.faceId, name: input.part.name });
    return await uploadResolved({ resolved, part: input.part, channel: input.channel, uploader: input.config.uploader! });
  } catch (error) {
    input.config.log("adapter-qq-official: face image degraded", safeError(error));
    return undefined;
  }
}

async function appendPreparedPart(input: {
  finalParts: FinalPart[];
  part: QQOutboundPart;
  channel: Message["channel"];
  config: SenderConfig;
}): Promise<void> {
  if (input.part.kind === "text") {
    pushMergedText({ finalParts: input.finalParts, content: input.part.content });
    return;
  }
  const fileInfo = await resolveFaceFileInfo({ part: input.part, channel: input.channel, config: input.config });
  if (fileInfo !== undefined) input.finalParts.push({ part: input.part, fileInfo });
}

async function prepareFinalParts(input: {
  parts: QQOutboundPart[];
  channel: Message["channel"];
  config: SenderConfig;
}): Promise<FinalPart[]> {
  const finalParts: FinalPart[] = [];
  for (const part of input.parts) {
    await appendPreparedPart({ finalParts, part, channel: input.channel, config: input.config });
  }
  return finalParts;
}

function hasExplicitGroupTracker(input: {
  channel: Message["channel"];
  explicitMsgId: string | undefined;
  tracker: QQReplyTrackerLike | undefined;
}): boolean {
  if (input.channel.type !== "group") return false;
  if (input.explicitMsgId === undefined) return false;
  return input.tracker !== undefined;
}

function reserveExplicitParts(input: {
  channelId: string;
  msgId: string;
  tracker: QQReplyTrackerLike;
  count: number;
}): QQPassiveReservation[] {
  const out: QQPassiveReservation[] = [];
  for (let index = 0; index < input.count; index += 1) {
    const slot = input.tracker.reserveExplicitReply({ groupId: input.channelId, msgId: input.msgId });
    if (!slot) break;
    out.push(slot);
  }
  return out;
}

function reserveAutoParts(input: {
  groupId: string;
  tracker: QQReplyTrackerLike;
  count: number;
}): { ok: boolean; reserved: QQPassiveReservation[] } {
  const reserved: QQPassiveReservation[] = [];
  for (let index = 0; index < input.count; index += 1) {
    const slot = input.tracker.reserveAutoReply({ groupId: input.groupId });
    if (!slot) return { ok: false, reserved };
    reserved.push(slot);
  }
  return { ok: true, reserved };
}

function reserveForFinalParts(input: {
  channel: Message["channel"];
  explicitMsgId: string | undefined;
  autoGroup: boolean;
  tracker: QQReplyTrackerLike | undefined;
  count: number;
}): ReservationOutcome {
  if (hasExplicitGroupTracker({ channel: input.channel, explicitMsgId: input.explicitMsgId, tracker: input.tracker })) {
    return {
      ok: true,
      reservations: reserveExplicitParts({
        channelId: input.channel.id,
        msgId: input.explicitMsgId!,
        tracker: input.tracker!,
        count: input.count,
      }),
    };
  }
  if (!input.autoGroup) return { ok: true, reservations: [] };
  const outcome = reserveAutoParts({ groupId: input.channel.id, tracker: input.tracker!, count: input.count });
  if (outcome.ok) return { ok: true, reservations: outcome.reserved };
  for (const slot of outcome.reserved) slot.release();
  return { ok: false, reservations: [] };
}

function payloadForItem(input: { item: PreparedItem; privateFallbackMsgId?: string }): QQMessagePayload {
  const fields: { part: QQOutboundPart; fileInfo?: string; msgId?: string; msgSeq?: number } = { part: input.item.part };
  if (input.item.fileInfo !== undefined) fields.fileInfo = input.item.fileInfo;
  if (input.item.reservation !== undefined) {
    fields.msgId = input.item.reservation.msgId;
    fields.msgSeq = input.item.reservation.msgSeq;
  } else if (input.privateFallbackMsgId !== undefined) {
    // Private keeps the legacy msg_id passthrough; a group explicit reply without a slot is proactive.
    fields.msgId = input.privateFallbackMsgId;
  }
  return buildQQPartPayload(fields);
}

function releaseRemaining(input: { prepared: PreparedItem[]; fromIndex: number }): void {
  for (let index = input.fromIndex; index < input.prepared.length; index += 1) {
    input.prepared[index]?.reservation?.release();
  }
}

function handlePartFailure(input: {
  error: unknown;
  index: number;
  prepared: PreparedItem[];
  item: PreparedItem;
  log: (...args: unknown[]) => void;
}): void {
  input.item.reservation?.release();
  if (input.item.part.kind === "text") {
    releaseRemaining({ prepared: input.prepared, fromIndex: input.index + 1 });
    throw input.error;
  }
  input.log("adapter-qq-official: face image send degraded", safeError(input.error));
}

function receiptIdOf(receipt: QQMessageReceipt): string {
  return typeof receipt?.id === "string" ? receipt.id : "";
}

function nextFirstId(input: { firstId: string; receipt: QQMessageReceipt }): string {
  if (input.firstId.length > 0) return input.firstId;
  return receiptIdOf(input.receipt);
}

function toPreparedItems(input: {
  finalParts: FinalPart[];
  reservations: Array<QQPassiveReservation | undefined>;
}): PreparedItem[] {
  return input.finalParts.map((part, index) => {
    const reservation = input.reservations[index];
    const item: PreparedItem = { part: part.part };
    if (reservation !== undefined) item.reservation = reservation;
    if (part.fileInfo !== undefined) item.fileInfo = part.fileInfo;
    return item;
  });
}

function failureOf(input: { lastError: unknown }): Error {
  if (input.lastError instanceof Error) return input.lastError;
  return new Error("adapter-qq-official: message send failed");
}

async function sendPrepared(input: {
  message: Message;
  finalParts: FinalPart[];
  reservations: Array<QQPassiveReservation | undefined>;
  explicitMsgId: string | undefined;
  config: SenderConfig;
}): Promise<{ id: string }> {
  const prepared = toPreparedItems({ finalParts: input.finalParts, reservations: input.reservations });
  const privateFallbackMsgId = input.message.channel.type === "private" ? input.explicitMsgId : undefined;
  let firstId = "";
  let sentCount = 0;
  let lastError: unknown;
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index]!;
    const payload = payloadForItem({ item, ...(privateFallbackMsgId === undefined ? {} : { privateFallbackMsgId }) });
    try {
      const receipt = await dispatchTo({ api: input.config.api, channel: input.message.channel, payload });
      item.reservation?.commit();
      sentCount += 1;
      firstId = nextFirstId({ firstId, receipt });
    } catch (error) {
      lastError = error;
      handlePartFailure({ error, index, prepared, item, log: input.config.log });
    }
  }
  if (sentCount === 0) throw failureOf({ lastError });
  return { id: firstId };
}

function makeFallback(input: {
  message: Message;
  strippedText: string;
  explicitMsgId?: string;
  config: SenderConfig;
}): (proactive: boolean) => Promise<{ id: string }> {
  return (proactive) =>
    fallbackText({
      message: input.message,
      strippedText: input.strippedText,
      ...(input.explicitMsgId === undefined ? {} : { explicitMsgId: input.explicitMsgId }),
      config: input.config,
      proactive,
    });
}

async function prepareAndReserve(input: {
  parts: QQOutboundPart[];
  channel: Message["channel"];
  explicitMsgId: string | undefined;
  autoGroup: boolean;
  config: SenderConfig;
}): Promise<{ ok: boolean; finalParts: FinalPart[]; reservations: Array<QQPassiveReservation | undefined> }> {
  const finalParts = await prepareFinalParts({ parts: input.parts, channel: input.channel, config: input.config });
  if (finalParts.length === 0) throw emptyContentError();
  const reserved = reserveForFinalParts({
    channel: input.channel,
    explicitMsgId: input.explicitMsgId,
    autoGroup: input.autoGroup,
    tracker: input.config.tracker,
    count: finalParts.length,
  });
  if (!reserved.ok) return { ok: false, finalParts, reservations: [] };
  const degraded = reserved.reservations.length < finalParts.length &&
    hasExplicitGroupTracker({ channel: input.channel, explicitMsgId: input.explicitMsgId, tracker: input.config.tracker });
  if (degraded) input.config.log("adapter-qq-official: passive reply quota exhausted; remaining parts sent proactively");
  return { ok: true, finalParts, reservations: reserved.reservations };
}

async function sendWithImages(input: {
  message: Message;
  content: string;
  explicitMsgId?: string;
  config: SenderConfig;
}): Promise<{ id: string }> {
  const channel = input.message.channel;
  const segments = planFaceOutbound({ text: input.content });
  const strippedText = joinTextSegments(segments);
  const fallback = makeFallback({
    message: input.message,
    strippedText,
    ...(input.explicitMsgId === undefined ? {} : { explicitMsgId: input.explicitMsgId }),
    config: input.config,
  });
  if (!canSendImages(input.config)) return fallback(false);
  const autoGroup = isAutoGroup({ channel, explicitMsgId: input.explicitMsgId, tracker: input.config.tracker });
  const explicitGroup = hasExplicitGroupTracker({ channel, explicitMsgId: input.explicitMsgId, tracker: input.config.tracker });
  const allowedParts = allowedPartsFor({
    autoGroup,
    explicitGroup,
    explicitMsgId: input.explicitMsgId,
    channel,
    tracker: input.config.tracker,
    maxParts: input.config.maxParts,
  });
  if (allowedParts <= 0) return fallback(true);
  const parts = planQQOutboundParts({ segments, maxParts: allowedParts, maxTextLen: input.config.maxTextLen });
  if (parts.length === 0) throw emptyContentError();
  const prepared = await prepareAndReserve({ parts, channel, explicitMsgId: input.explicitMsgId, autoGroup, config: input.config });
  if (!prepared.ok) return fallback(true);
  return sendPrepared({
    message: input.message,
    finalParts: prepared.finalParts,
    reservations: prepared.reservations,
    explicitMsgId: input.explicitMsgId,
    config: input.config,
  });
}

function buildConfig(options: QQOutboundSenderOptions): SenderConfig {
  const codec = options.faceCodec ?? qqFaceCodec;
  const markdownSafe = options.markdownSafe ?? codec.markdownSafe === true;
  return {
    api: options.api,
    tracker: options.tracker,
    faceImages: options.faceImages,
    uploader: options.uploader,
    markdownSafe,
    imagesEnabled: options.faceImagesEnabled !== false,
    maxTextLen: positive(options.maxTextLen, 2000),
    maxParts: positive(options.maxParts, 5),
    log: options.log ?? (() => {}),
  };
}

export function createQQOutboundSender(options: QQOutboundSenderOptions): QQOutboundSender {
  const config = buildConfig(options);
  return {
    async send(message: Message): Promise<{ id: string }> {
      const channel = message.channel;
      if (channel.type !== "group" && channel.type !== "private") {
        throw new Error(`adapter-qq-official: unsupported channel type "${channel.type}"`);
      }
      const collected = collectMessageContent(message);
      return sendWithImages({
        message,
        content: collected.content,
        ...(collected.explicitMsgId === undefined ? {} : { explicitMsgId: collected.explicitMsgId }),
        config,
      });
    },
    dispose(): void {
      /* no timers or handles held by the sender itself */
    },
  };
}
