// SPDX-License-Identifier: MPL-2.0
/**
 * Session contracts (`session@1`) and the 0.1 default scope policy.
 * Scope identifiers live in a fresh, opaque namespace (`scp_` prefix); legacy
 * `chatId`/`sessionKey` templates are never parsed or emitted here.
 */
export type SessionRole = "system" | "user" | "assistant" | "tool";

export interface SessionOrigin {
  platform: string;
  botAccount: string;
  channelId: string;
  senderId?: string;
}

export interface SessionEntry {
  id: string;
  scopeId: string;
  seq: number;
  role: SessionRole;
  content: string;
  segments?: unknown[];
  origin?: SessionOrigin;
  meta?: Record<string, unknown>;
  at: number;
}

export interface SessionAppendInput {
  role: SessionRole;
  content: string;
  segments?: unknown[];
  origin?: SessionOrigin;
  meta?: Record<string, unknown>;
  at?: number;
}

export interface SessionHistoryOptions {
  limit?: number;
  maxMessages?: number;
  maxChars?: number;
  includeSystem?: boolean;
}

export interface SessionStats {
  scopeId: string;
  count: number;
  firstAt: number | null;
  lastAt: number | null;
  resetCount: number;
}

export interface SessionService {
  append(scopeId: string, input: SessionAppendInput | SessionAppendInput[]): Promise<SessionEntry[]>;
  history(scopeId: string, options?: SessionHistoryOptions): Promise<SessionEntry[]>;
  reset(scopeId: string): Promise<void>;
  scopes(): Promise<string[]>;
  stats(scopeId: string): Promise<SessionStats>;
  close(): Promise<void>;
}

export type ContainerKind = "dm" | "group" | "channel" | "thread";

export interface ChatRef {
  platform: string;
  botAccount: string;
  container: { kind: ContainerKind; id: string; parentId?: string };
  threadId?: string;
  /** Private-chat peer identity; falls back to senderId and then container.id. */
  peerId?: string;
  senderId?: string;
}

/**
 * Scope policy. 0.1 implements `container: "per-chat"` with `dmScope`
 * `per-channel-peer` (default) or `per-channel` and group mode
 * `"group-shared"` (default, explicit value accepted). The remaining fields
 * and values are reserved extension points for 0.2+: any explicit unsupported
 * value (`group` other than `"group-shared"`, `memoryScope`, `threadInherit`,
 * unsupported `container`/`dmScope`) is rejected by `resolveScopeId`.
 */
export interface ScopePolicy {
  container?: "per-chat" | "per-thread" | "per-guild" | "linked-channels";
  dmScope?: "per-channel-peer" | "per-channel" | "per-account-channel-peer" | "per-peer" | "main";
  threadInherit?: "none" | "summary" | "full";
  group?: "group-shared" | "per-member" | "hybrid";
  memoryScope?: "session" | "member" | "member-platform" | "group" | "global";
}

export const DEFAULT_SCOPE_POLICY: Readonly<Required<Pick<ScopePolicy, "container" | "dmScope">>> = {
  container: "per-chat",
  dmScope: "per-channel-peer",
};

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const SEPARATOR = "\u001f";

function encodeBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += BASE64URL[b0 >> 2]!;
    out += BASE64URL[((b0 & 0x03) << 4) | (b1 >> 4)]!;
    if (i + 1 < bytes.length) out += BASE64URL[((b1 & 0x0f) << 2) | (b2 >> 6)]!;
    if (i + 2 < bytes.length) out += BASE64URL[b2 & 0x3f]!;
  }
  return out;
}

function requireNonEmpty(label: string, value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`scope: ${label} must be a non-empty string`);
  }
  return value;
}

interface ScopeParts {
  platform: string;
  botAccount: string;
  kind: string;
  containerId: string;
}

function readScopeParts(chat: ChatRef): ScopeParts {
  if (!chat || typeof chat !== "object") throw new Error("scope: chat must be an object");
  if (!chat.container || typeof chat.container !== "object") throw new Error("scope: chat.container is required");
  return {
    platform: requireNonEmpty("platform", chat.platform),
    botAccount: requireNonEmpty("botAccount", chat.botAccount),
    kind: requireNonEmpty("container.kind", chat.container.kind),
    containerId: requireNonEmpty("container.id", chat.container.id),
  };
}

type SupportedDmScope = "per-channel-peer" | "per-channel";

function dmScopeFields(chat: ChatRef, parts: ScopeParts, dmScope: SupportedDmScope): string[] {
  if (dmScope === "per-channel-peer") {
    const peer = chat.peerId ?? chat.senderId ?? parts.containerId;
    return ["peer", requireNonEmpty("peerId", peer)];
  }
  return ["channel", parts.containerId];
}

function containerScopeFields(chat: ChatRef, parts: ScopeParts): string[] {
  const fields = [parts.containerId];
  if (parts.kind !== "thread") return fields;
  if (typeof chat.container.parentId === "string" && chat.container.parentId.length > 0) {
    fields.push(chat.container.parentId);
  }
  return fields;
}

const SUPPORTED_DM_SCOPES = new Set<string>(["per-channel-peer", "per-channel"]);

function isPolicyObject(policy: unknown): policy is ScopePolicy {
  if (typeof policy !== "object") return false;
  if (policy === null) return false;
  if (Array.isArray(policy)) return false;
  return true;
}

function throwUnsupportedPolicy(name: string, value: unknown): never {
  throw new Error(`scope: ${name} "${String(value)}" is not supported in 0.1`);
}

function assertSupportedPolicy(name: string, value: unknown, allowed?: string): void {
  if (value === undefined) return;
  if (allowed === undefined) throwUnsupportedPolicy(name, value);
  if (value === allowed) return;
  throwUnsupportedPolicy(name, value);
}

function resolveDmScope(policy: ScopePolicy): SupportedDmScope {
  const dmScope = policy.dmScope ?? DEFAULT_SCOPE_POLICY.dmScope;
  if (SUPPORTED_DM_SCOPES.has(dmScope)) return dmScope as SupportedDmScope;
  throwUnsupportedPolicy("dmScope", dmScope);
}

function validatePolicy(policy: ScopePolicy): SupportedDmScope {
  if (!isPolicyObject(policy)) throw new Error("scope: policy must be an object");
  const containerMode = policy.container ?? DEFAULT_SCOPE_POLICY.container;
  if (containerMode !== "per-chat") throwUnsupportedPolicy("container mode", containerMode);
  assertSupportedPolicy("group mode", policy.group, "group-shared");
  assertSupportedPolicy("memoryScope", policy.memoryScope);
  assertSupportedPolicy("threadInherit", policy.threadInherit);
  return resolveDmScope(policy);
}

/**
 * Deterministically derive an opaque scope id from a chat reference.
 * Defaults: group/channel/thread `per-chat` (group-shared); dm `per-channel-peer`.
 * Unsupported explicit policies are rejected before any id is generated.
 */
export function resolveScopeId(chat: ChatRef, policy: ScopePolicy = {}): string {
  const dmScope = validatePolicy(policy);
  const parts = readScopeParts(chat);
  const tail =
    parts.kind === "dm" ? dmScopeFields(chat, parts, dmScope) : containerScopeFields(chat, parts);
  const fields = ["scp1", parts.platform, parts.botAccount, parts.kind, ...tail];
  return `scp_${encodeBase64Url(fields.join(SEPARATOR))}`;
}
