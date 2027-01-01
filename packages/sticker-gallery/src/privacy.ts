// SPDX-License-Identifier: MPL-2.0
import type { HostApi } from "@roost/sdk";
export const MAX_IDENTITY_LENGTH = 128;
const DOMAIN = "stk1";
const UNSAFE_IDENTITY_RE = /[\p{Cc}\p{Cf}\u2028\u2029\s]/u;
const SENDER_TOKEN_RE = /^h_[0-9a-f]{16}$/;
export function isSafeRawIdentity(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_IDENTITY_LENGTH) return false;
  return !UNSAFE_IDENTITY_RE.test(value);
}
export function deriveSenderId(host: HostApi, platform: string, botId: string, senderId: string): string {
  const input = [DOMAIN, "sender", platform, botId, senderId].join("\0");
  return `h_${host.sha256(input).toLowerCase().slice(0, 16)}`;
}
export function deriveScopeId(host: HostApi, scopeId: string): string {
  return `s_${host.sha256(`${DOMAIN}\0scope\0${scopeId}`).toLowerCase().slice(0, 16)}`;
}
export function isHashedSenderId(value: string): boolean { return SENDER_TOKEN_RE.test(value); }
