// SPDX-License-Identifier: MPL-2.0
/**
 * Runtime conversation event recorder: unified inbound/outbound summaries for
 * SSE broadcast, the sandbox events panel and headless `inspect_events`.
 * Text content stays in memory only; logs and HTTP surfaces carry no bodies.
 */
import type { Message } from "@roost/sdk";
import type { RoostRuntime } from "@roost/runtime";

export interface RuntimeEventSummary {
  seq: number;
  kind: "inbound" | "outbound";
  id: string;
  text: string;
  channelId: string;
  senderId: string | undefined;
  timestamp: number;
}

export interface RuntimeEventLog {
  append(kind: "inbound" | "outbound", message: Message): RuntimeEventSummary;
  list(cap?: number): RuntimeEventSummary[];
  size(): number;
  /** Replaces the current history with the given summaries (snapshot restore). */
  restore(summaries: readonly RuntimeEventSummary[]): void;
  close(): void;
}

const DEFAULT_EVENT_LIMIT = 1000;

const RENDERABLE_SEGMENT_TYPES = new Set(["text", "markdown"]);

function isRenderableSegment(segment: { type: string; text?: unknown }): segment is { type: string; text: string } {
  if (!RENDERABLE_SEGMENT_TYPES.has(segment.type)) return false;
  return typeof segment.text === "string";
}

export function messageText(message: Message): string {
  const parts: string[] = [];
  for (const segment of message.segments) {
    if (isRenderableSegment(segment)) parts.push(segment.text);
  }
  return parts.join("");
}

export function summarizeMessage(kind: "inbound" | "outbound", message: Message, seq: number): RuntimeEventSummary {
  return {
    seq,
    kind,
    id: message.id,
    text: messageText(message),
    channelId: message.channel.id,
    senderId: message.sender.id,
    timestamp: message.timestamp,
  };
}

export function createRuntimeEventLog(limit: number = DEFAULT_EVENT_LIMIT): RuntimeEventLog {
  let events: RuntimeEventSummary[] = [];
  let nextSeq = 1;
  return {
    append(kind, message) {
      const summary = summarizeMessage(kind, message, nextSeq);
      nextSeq += 1;
      events.push(summary);
      if (events.length > limit) events = events.slice(events.length - limit);
      return summary;
    },
    list(cap: number = DEFAULT_EVENT_LIMIT) {
      return events.slice(Math.max(0, events.length - cap));
    },
    size() {
      return events.length;
    },
    restore(summaries) {
      const restored = summaries.slice(-limit).map((event) => ({ ...event }));
      events = restored;
      nextSeq = restored.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
    },
    close() {
      events = [];
    },
  };
}

export interface RuntimeEventSubscription {
  log: RuntimeEventLog;
  close(): void;
}

export interface SubscribeRuntimeEventsOptions {
  limit?: number;
  onEvent?(event: RuntimeEventSummary): void;
}

/**
 * Subscribes the log to the runtime: inbound messages arrive on the kernel
 * `message.received` event, outbound replies via the local adapter bridge.
 * `onEvent` observes each recorded summary (used for SSE broadcast).
 */
export function subscribeRuntimeEvents(runtime: RoostRuntime, options: SubscribeRuntimeEventsOptions = {}): RuntimeEventSubscription {
  const log = createRuntimeEventLog(options.limit);
  const offKernel = runtime.ctx.on("message.received", (...args: unknown[]) => {
    const message = args[0] as Message | undefined;
    if (message === undefined) return;
    const summary = log.append("inbound", message);
    options.onEvent?.(summary);
  });
  const offReplies = runtime.local?.replies((message: Message) => {
    const summary = log.append("outbound", message);
    options.onEvent?.(summary);
  });
  return {
    log,
    close() {
      offKernel();
      offReplies?.();
      log.close();
    },
  };
}
