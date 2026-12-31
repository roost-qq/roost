// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/adapter-local — in-process local platform adapter (`platform: "local"`).
 * Inbound messages are emitted on the kernel `message.received` event; outbound
 * messages are delivered to `onSend` subscribers. No network or timers are used.
 */
import type { Context } from "@roost/kernel";
import type {
  AdapterBot,
  AdapterCapabilities,
  Message,
  ModuleDefinition,
  Segment,
} from "@roost/sdk";

export const PLATFORM = "local";
export const SERVICE_NAME = "adapter.local@1";
export const CAPABILITIES_SERVICE_NAME = "adapter.local.capabilities@1";
export const MESSAGE_RECEIVED_EVENT = "message.received";
export const DEFAULT_BOT_ID = "local-bot";
export const DEFAULT_SENDER_ID = "local-user";
export const DEFAULT_CHANNEL_ID = "local";

export const LOCAL_CAPABILITIES: AdapterCapabilities = {
  markdown: false,
  buttons: false,
  recall: false,
  edit: false,
  mediaUpload: false,
  maxTextLen: 4000,
};

export interface LocalChannelInput {
  id?: string;
  type?: "private" | "group";
}

export interface LocalSenderInput {
  id?: string;
  role?: "owner" | "admin" | "member";
}

export interface LocalInboundInput {
  id?: string;
  text?: string;
  segments?: Segment[];
  channel?: LocalChannelInput;
  sender?: LocalSenderInput;
  botId?: string;
}

export interface LocalAdapterConfig {
  botId?: string;
  capabilities?: Partial<AdapterCapabilities>;
  logger?: (line: string) => void;
  now?: () => number;
  uuid?: () => string;
  emit?: (message: Message) => void;
}

export interface LocalAdapter extends AdapterBot {
  readonly platform: "local";
  readonly capabilities: AdapterCapabilities;
  readonly ready: Promise<void>;
  emitInbound(input?: LocalInboundInput): Message;
  onSend(listener: (message: Message) => void): () => void;
}

const DEFAULT_CHANNEL: LocalChannelInput = { id: DEFAULT_CHANNEL_ID, type: "private" };
const DEFAULT_SENDER: LocalSenderInput = { id: DEFAULT_SENDER_ID };
const CHANNEL_TYPES = new Set(["private", "group"]);
const ROLES = new Set(["owner", "admin", "member"]);

function fail(detail: string): never {
  throw new Error(`adapter-local: ${detail}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) fail(`${label} must be a non-empty string`);
  return value;
}

function buildSegments(input: LocalInboundInput): Segment[] {
  if (input.text !== undefined && input.segments !== undefined) fail("provide either text or segments, not both");
  if (input.segments !== undefined) {
    if (!Array.isArray(input.segments) || input.segments.length === 0) fail("segments must be a non-empty array");
    return input.segments.map((segment) => {
      if (!isRecord(segment)) fail("each segment must be an object with a string type");
      const record = segment as unknown as Record<string, unknown>;
      nonEmptyString(record.type, "segment.type");
      return { ...segment } as Segment;
    });
  }
  if (input.text === undefined) fail("text or segments is required");
  return [{ type: "text", text: nonEmptyString(input.text, "text") }];
}

function buildChannel(raw: LocalChannelInput | undefined): Message["channel"] {
  if (raw === undefined) return { id: DEFAULT_CHANNEL.id!, type: "private" };
  if (!isRecord(raw)) fail("channel must be an object");
  const fields = raw as unknown as Record<string, unknown>;
  const id = fields.id === undefined ? DEFAULT_CHANNEL.id! : nonEmptyString(fields.id, "channel.id");
  const type = fields.type === undefined ? "private" : fields.type;
  if (typeof type !== "string" || !CHANNEL_TYPES.has(type)) fail('channel.type must be "private" or "group"');
  return { id, type: type as "private" | "group" };
}

function buildSender(raw: LocalSenderInput | undefined): Message["sender"] {
  if (raw === undefined) return { id: DEFAULT_SENDER.id! };
  if (!isRecord(raw)) fail("sender must be an object");
  const fields = raw as unknown as Record<string, unknown>;
  const id = nonEmptyString(fields.id, "sender.id");
  if (fields.role === undefined) return { id };
  if (typeof fields.role !== "string" || !ROLES.has(fields.role)) fail('sender.role must be "owner", "admin" or "member"');
  return { id, role: fields.role as "owner" | "admin" | "member" };
}

function normalizeInbound(input: LocalInboundInput | undefined, botId: string, now: () => number, uuid: () => string): Message {
  if (input !== undefined && !isRecord(input)) fail("inbound input must be an object");
  const raw: LocalInboundInput = input ?? {};
  const messageBotId = raw.botId === undefined ? botId : nonEmptyString(raw.botId, "botId");
  const id = raw.id === undefined ? uuid() : nonEmptyString(raw.id, "id");
  return {
    id,
    platform: PLATFORM,
    botId: messageBotId,
    channel: buildChannel(raw.channel),
    sender: buildSender(raw.sender),
    segments: buildSegments(raw),
    timestamp: now(),
  };
}

function buildCapabilities(overrides: Partial<AdapterCapabilities> | undefined): AdapterCapabilities {
  if (overrides !== undefined && !isRecord(overrides)) fail("capabilities must be an object");
  const merged: AdapterCapabilities = { ...LOCAL_CAPABILITIES, ...overrides };
  if (!Number.isInteger(merged.maxTextLen) || merged.maxTextLen < 1) fail("capabilities.maxTextLen must be a positive integer");
  return Object.freeze(merged);
}

export function createLocalAdapter(config: LocalAdapterConfig = {}): LocalAdapter {
  const botId = config.botId === undefined ? DEFAULT_BOT_ID : nonEmptyString(config.botId, "botId");
  if (config.logger !== undefined && typeof config.logger !== "function") fail("logger must be a function");
  const logger = config.logger;
  const now = config.now ?? Date.now;
  const uuid = config.uuid ?? (() => globalThis.crypto.randomUUID());
  const capabilities = buildCapabilities(config.capabilities);
  const listeners = new Set<(message: Message) => void>();
  let closed = false;

  const assertOpen = (): void => {
    if (closed) fail("adapter is closed");
  };
  const deliver = (message: Message): void => {
    const targets = [...listeners];
    if (targets.length === 0) logger?.(`[adapter-local] outbound ${message.id} has no subscribers`);
    for (const listener of targets) {
      try {
        listener(message);
      } catch {
        logger?.(`[adapter-local] outbound listener failed for ${message.id}`);
      }
    }
  };

  return {
    id: botId,
    platform: PLATFORM,
    capabilities,
    ready: Promise.resolve(),
    emitInbound(input?: LocalInboundInput): Message {
      assertOpen();
      const message = normalizeInbound(input, botId, now, uuid);
      config.emit?.(message);
      return message;
    },
    onSend(listener: (message: Message) => void): () => void {
      if (typeof listener !== "function") fail("listener must be a function");
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async send(message: Message): Promise<{ id: string }> {
      assertOpen();
      if (!isRecord(message)) fail("outbound message must be an object");
      nonEmptyString(message.id, "message.id");
      deliver(message);
      return { id: message.id };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      listeners.clear();
    },
  };
}

export const localAdapterModule: ModuleDefinition<LocalAdapterConfig> = {
  name: "adapter-local",
  apply(rawCtx, config = {}) {
    const ctx = rawCtx as Context;
    const adapter = createLocalAdapter({ ...config, emit: (message) => ctx.emit(MESSAGE_RECEIVED_EVENT, message) });
    ctx.provide(SERVICE_NAME, adapter);
    ctx.provide(CAPABILITIES_SERVICE_NAME, adapter.capabilities);
    return async () => {
      await adapter.close();
    };
  },
};
