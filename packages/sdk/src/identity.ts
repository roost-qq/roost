// SPDX-License-Identifier: MPL-2.0
/**
 * Structured identity parsing and matching (R-006).
 *
 * `platform:id` is a qualified identity: split on the FIRST colon only, so
 * later colons belong to the id. Entries without a colon are platform-agnostic
 * raw ids. No trimming or case folding is performed; empty or malformed
 * entries never match (fail-closed, OWASP ASVS 5.0.0 V6 6.8.1 namespace+id).
 */
export type ParsedIdentity =
  | { kind: "qualified"; platform: string; id: string }
  | { kind: "raw"; id: string };

export function parseIdentity(entry: string): ParsedIdentity | undefined {
  if (typeof entry !== "string" || entry.length === 0) return undefined;
  const colon = entry.indexOf(":");
  if (colon === -1) return { kind: "raw", id: entry };
  const platform = entry.slice(0, colon);
  const id = entry.slice(colon + 1);
  if (platform.length === 0 || id.length === 0) return undefined;
  return { kind: "qualified", platform, id };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isIdentityTarget(value: unknown): value is { platform: string; id: string } {
  return typeof value === "object" && value !== null;
}

export function matchesIdentity(entry: string, target: { platform: string; id: string }): boolean {
  if (!isIdentityTarget(target) || !isNonEmptyString(target.id)) return false;
  const parsed = parseIdentity(entry);
  if (!parsed) return false;
  if (parsed.kind === "raw") return parsed.id === target.id;
  if (!isNonEmptyString(target.platform)) return false;
  return parsed.platform === target.platform && parsed.id === target.id;
}
