// SPDX-License-Identifier: MPL-2.0
/** @roost/sdk — public contracts for Roost modules. Types are the source of truth. */
export * from "./host.js";
export * from "./storage.js";
export * from "./session.js";
export * from "./identity.js";
export * from "./keys.js";
import type { MessageAttachment } from "./attachment.js";

export const MANIFEST_API_VERSION = 1 as const;

export type ModuleKind =
  | "shell"
  | "ui"
  | "adapter"
  | "ai-provider"
  | "agent"
  | "feature"
  | "storage"
  | "panel"
  | "tool";

export type Platform = "node" | "android" | "ios" | "dsh";

export type Permission =
  | "net"
  | "fs:data"
  | "storage"
  | "spawn"
  | "native"
  | "notify"
  | "schedule"
  | "clipboard";

export type IsolationTier = "in-process" | "worker" | "process";

export type Segment =
  | { type: "text"; text: string }
  | { type: "mention"; userId: string }
  | { type: "image"; url?: string; file?: string }
  | { type: "reply"; messageId: string }
  | { type: "markdown"; text: string }
  | { type: string; [key: string]: unknown };

export interface Message {
  id: string;
  platform: string;
  botId: string;
  channel: { id: string; type: "group" | "private" | "channel" };
  sender: { id: string; role?: "owner" | "admin" | "member" };
  segments: Segment[];
  timestamp: number;
  attachments?: MessageAttachment[];
}

export interface AdapterCapabilities {
  markdown: boolean;
  buttons: boolean;
  recall: boolean;
  edit: boolean;
  mediaUpload: boolean;
  maxTextLen: number;
  rateLimit?: number;
}

export interface ModuleManifest {
  name: string;
  version: string;
  kind: ModuleKind;
  description?: string;
  license: string;
  licenseClass?: "oss" | "source-available" | "proprietary";
  api: typeof MANIFEST_API_VERSION;
  engines: { kernel: string };
  platforms: Platform[];
  permissions?: Permission[];
  isolation?: IsolationTier;
  provides?: string[];
  requires?: string[];
  deps?: Record<string, unknown>;
  maintainers?: string[];
  sourceUrl?: string;
  attribution?: string;
  aiHints?: Record<string, unknown>;
}

export interface ModuleDefinition<C = unknown> {
  name: string;
  inject?: string[];
  apply(ctx: unknown, config: C): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}

export function defineModule<T extends ModuleDefinition<never>>(mod: T): T {
  return mod;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

const KIND_NAMES = ["shell", "ui", "adapter", "ai-provider", "agent", "feature", "storage", "panel", "tool"];
const KINDS: ReadonlySet<string> = new Set(KIND_NAMES);

const PLATFORMS: ReadonlySet<string> = new Set(["node", "android", "ios", "dsh"]);

export function validateManifest(value: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) {
    return { ok: false, errors: ["manifest must be an object"] };
  }
  const m = value as Record<string, unknown>;
  if (typeof m.name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(m.name)) {
    errors.push("name must be lowercase kebab-case");
  }
  if (typeof m.version !== "string" || !/^\d+\.\d+\.\d+/.test(m.version)) {
    errors.push("version must be semver");
  }
  if (typeof m.kind !== "string" || !KINDS.has(m.kind)) errors.push("kind is invalid");
  if (typeof m.license !== "string" || m.license.length === 0) errors.push("license is required");
  if (m.api !== MANIFEST_API_VERSION) errors.push(`api must be ${MANIFEST_API_VERSION}`);
  if (typeof m.engines !== "object" || m.engines === null || typeof (m.engines as { kernel?: unknown }).kernel !== "string") {
    errors.push("engines.kernel is required");
  }
  if (!Array.isArray(m.platforms) || m.platforms.length === 0 || m.platforms.some((p) => !PLATFORMS.has(String(p)))) {
    errors.push("platforms must be a non-empty array of valid platforms");
  }
  if (m.permissions !== undefined && !Array.isArray(m.permissions)) errors.push("permissions must be an array");
  return { ok: errors.length === 0, errors };
}

export const CONTRACTS = {
  host: "host@1",
  memory: "memory@1",
  tts: "tts@1",
  asr: "asr@1",
  aiChat: "ai.chat@1",
  adapter: "adapter@1",
  ui: "ui@1",
  storageKv: "storage.kv@1",
  filesStore: "files.store@1",
  session: "session@1",
  attachmentResolve: "attachments.resolve@1",
} as const;

export * from "./ai.js";
export * from "./attachment.js";
export * from "./face.js";
export * from "./modality.js";
export * from "./files.js";

export interface MemoryService {
  recall(query: string, scope: { botId: string; channelId: string; userId?: string }): Promise<unknown[]>;
  remember(entry: { text: string; scope: { botId: string; channelId: string; userId?: string } }): Promise<void>;
}

/** Adapter contract (`adapter@1`): platform modules connect and emit unified messages. */
export interface AdapterRuntime {
  log(...args: unknown[]): void;
  timers: {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  /** Inbound message callback: adapters hand normalized messages to the kernel. */
  emitMessage(message: Message): void | Promise<void>;
}

export interface AdapterBot {
  readonly id: string;
  send(message: Message): Promise<{ id: string }>;
  close(): Promise<void>;
}

export interface AdapterSpec<C = unknown> {
  platform: string;
  name?: string;
  events: string[];
  connect(rawConfig: C, runtime: AdapterRuntime): Promise<AdapterBot>;
}
