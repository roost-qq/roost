// SPDX-License-Identifier: MPL-2.0
/**
 * Access control (owner/admin, whitelist/blacklist) and persistent group
 * switches backed by `storage.kv@1` with an in-memory fallback.
 *
 * Permissions are evaluated strictly from the current sender's platform
 * identity; quoted or historical messages never grant authority.
 */
import type { Message, StorageKvService } from "@roost/sdk";
import type { AccessConfig, ResolvedAccessConfig } from "./config.js";
export interface AccessResult {
  allowed: boolean;
  reason?: string;
}
export interface IdentityTarget {
  platform: string;
  id: string;
}
export interface ActorIdentity {
  id: string;
  platform: string;
}
export interface GroupSwitchTarget {
  platform: string;
  botAccount: string;
  channelId: string;
}
export interface GroupSwitchStore {
  isEnabled(target: GroupSwitchTarget): Promise<boolean>;
  setEnabled(target: GroupSwitchTarget, enabled: boolean): Promise<void>;
}
export interface GroupSwitchStoreOptions {
  kv: () => StorageKvService | undefined;
  namespace: string;
  defaultEnabled: boolean;
  warn?: (event: string, fields: Record<string, unknown>) => void;
}
const GROUP_SWITCH_V2_PREFIX = "group-switch:v2:";
function validateSwitchTarget(target: GroupSwitchTarget): void {
  for (const [field, value] of [
    ["platform", target.platform],
    ["botAccount", target.botAccount],
    ["channelId", target.channelId],
  ] as const) {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`group switch key: ${field} must be a non-empty string`);
    }
  }
}
function legacyGroupSwitchKey(target: GroupSwitchTarget): string {
  return `group-switch:${target.platform}:${target.botAccount}:${target.channelId}`;
}
/** Collision-free v2 key: `group-switch:v2:` + JSON array of [platform, botAccount, channelId]. */
export function groupSwitchKey(target: GroupSwitchTarget): string {
  validateSwitchTarget(target);
  return `${GROUP_SWITCH_V2_PREFIX}${JSON.stringify([target.platform, target.botAccount, target.channelId])}`;
}
/** `platform:id` splits at the first colon and must match platform+id; plain ids match on any platform. */
export function matchesIdentity(entries: readonly string[], target: IdentityTarget): boolean {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  return entries.some((entry) => matchesIdentityEntry(entry, target));
}
function matchesIdentityEntry(entry: string, target: IdentityTarget): boolean {
  if (typeof entry !== "string" || entry.length === 0) return false;
  const separator = entry.indexOf(":");
  if (separator < 0) return entry === target.id;
  const platform = entry.slice(0, separator), id = entry.slice(separator + 1);
  return platform.length > 0 && id.length > 0 && platform === target.platform && id === target.id;
}
function normalizeAccess(access: Partial<AccessConfig> = {}): ResolvedAccessConfig {
  return {
    owners: access.owners ?? [],
    admins: access.admins ?? [],
    whitelist: { users: access.whitelist?.users ?? [], groups: access.whitelist?.groups ?? [] },
    blacklist: { users: access.blacklist?.users ?? [], groups: access.blacklist?.groups ?? [] },
  };
}
function actorTarget(actor: ActorIdentity): IdentityTarget {
  return { platform: actor.platform, id: actor.id };
}
export function isOwner(actor: ActorIdentity, access: Partial<AccessConfig> = {}): boolean {
  return matchesIdentity(normalizeAccess(access).owners, actorTarget(actor));
}
export function isAdmin(actor: ActorIdentity, access: Partial<AccessConfig> = {}): boolean {
  return matchesIdentity(normalizeAccess(access).admins, actorTarget(actor));
}
export function isPrivileged(actor: ActorIdentity, access: Partial<AccessConfig> = {}): boolean {
  const resolved = normalizeAccess(access);
  const target = actorTarget(actor);
  if (matchesIdentity(resolved.owners, target)) return true;
  return matchesIdentity(resolved.admins, target);
}
function senderTarget(message: Message): IdentityTarget {
  return { platform: message.platform, id: message.sender?.id ?? "" };
}
function channelTarget(message: Message): IdentityTarget {
  return { platform: message.platform, id: message.channel?.id ?? "" };
}
function isGroupLike(message: Message): boolean {
  return message.channel?.type !== "private";
}
function blacklistReason(message: Message, access: ResolvedAccessConfig): string | undefined {
  if (matchesIdentity(access.blacklist.users, senderTarget(message))) return "blacklist-user";
  if (!isGroupLike(message)) return undefined;
  if (matchesIdentity(access.blacklist.groups, channelTarget(message))) return "blacklist-group";
  return undefined;
}
function whitelistReason(message: Message, access: ResolvedAccessConfig): string | undefined {
  const users = access.whitelist.users;
  if (users.length > 0 && !matchesIdentity(users, senderTarget(message))) return "whitelist-user";
  if (!isGroupLike(message)) return undefined;
  const groups = access.whitelist.groups;
  if (groups.length === 0) return undefined;
  if (matchesIdentity(groups, channelTarget(message))) return undefined;
  return "whitelist-group";
}
/**
 * Blacklist always rejects (including owners/admins). A non-empty whitelist
 * requires a match: `users` checks the sender, `groups` checks the channel for
 * group-like containers only (private chats are governed by `users`).
 */
export function checkAccess(message: Message, accessConfig: Partial<AccessConfig> = {}): AccessResult {
  const access = normalizeAccess(accessConfig);
  const black = blacklistReason(message, access);
  if (black !== undefined) return { allowed: false, reason: black };
  const white = whitelistReason(message, access);
  if (white !== undefined) return { allowed: false, reason: white };
  return { allowed: true };
}
/**
 * Group switch store: persist to KV before updating last-known memory (write
 * failures throw); KV read errors use last-known or fail closed (`false`);
 * missing KV degrades to memory with `defaultEnabled`.
 */
class KvGroupSwitchStore implements GroupSwitchStore {
  private readonly memory = new Map<string, boolean>();
  private warned = false;
  private readonly options: GroupSwitchStoreOptions;
  constructor(options: GroupSwitchStoreOptions) {
    this.options = options;
  }
  private warnFallback(reason: string): void {
    if (this.warned) return;
    this.warned = true;
    this.options.warn?.("storage-fallback", { reason });
  }
  private describeError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
  private remember(key: string, value: boolean): boolean { this.memory.set(key, value); return value; }
  private parseStored(raw: string | undefined): boolean | undefined { return raw === "1" ? true : raw === "0" ? false : undefined; }
  async isEnabled(target: GroupSwitchTarget): Promise<boolean> {
    let key: string;
    try {
      key = groupSwitchKey(target);
    } catch (error) {
      this.warnFallback(this.describeError(error));
      return false;
    }
    const kv = this.options.kv();
    if (!kv) {
      this.warnFallback("storage.kv@1 unavailable");
      return this.memory.get(key) ?? this.options.defaultEnabled;
    }
    try {
      const stored = this.parseStored(await kv.get(this.options.namespace, key));
      if (stored !== undefined) return this.remember(key, stored);
      const legacy = this.parseStored(await kv.get(this.options.namespace, legacyGroupSwitchKey(target)));
      if (legacy !== undefined) return this.remember(key, legacy);
      return this.options.defaultEnabled;
    } catch (error) {
      this.warnFallback(this.describeError(error));
      return this.memory.get(key) ?? false;
    }
  }
  async setEnabled(target: GroupSwitchTarget, enabled: boolean): Promise<void> {
    let key: string;
    try {
      key = groupSwitchKey(target);
    } catch (error) {
      throw new Error(`group switch persistence failed: ${this.describeError(error)}`);
    }
    const kv = this.options.kv();
    if (!kv) {
      this.warnFallback("storage.kv@1 unavailable");
      this.remember(key, enabled);
      return;
    }
    try {
      await kv.set(this.options.namespace, key, enabled ? "1" : "0");
    } catch (error) {
      throw new Error(`group switch persistence failed: ${this.describeError(error)}`);
    }
    this.remember(key, enabled);
  }
}
export function createGroupSwitchStore(options: GroupSwitchStoreOptions): GroupSwitchStore {
  return new KvGroupSwitchStore(options);
}
