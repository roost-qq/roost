// SPDX-License-Identifier: MPL-2.0
/**
 * Collision-free reversible composite key encoding (R-006).
 *
 * Format: a JSON array of strings, e.g. `["a","b:c"]`. JSON string escaping is
 * injective for JavaScript strings, and ES2019+ well-formed JSON.stringify
 * escapes lone surrogates as `\uXXXX` instead of emitting ill-formed UTF-16,
 * so every part boundary, `:`, U+001F, NUL, quote, backslash, Unicode text and
 * lone surrogate round-trips through JSON.parse unchanged. Because the array
 * structure is encoded explicitly (lengths/boundaries are syntax, not
 * delimiters in the payload), `["a","b:c"]`, `["a:b","c"]` and `["a","b","c"]`
 * always produce distinct keys, and no key can collide with another part list.
 * Unlike encodeURIComponent this never throws URIError on lone surrogates.
 */
export function encodeKey(parts: readonly string[]): string {
  if (!Array.isArray(parts) || parts.some((part) => typeof part !== "string")) {
    throw new TypeError("keys: encodeKey expects an array of strings");
  }
  return JSON.stringify(parts);
}

export function decodeKey(key: string): string[] | undefined {
  if (typeof key !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  if (parsed.some((part) => typeof part !== "string")) return undefined;
  return parsed as string[];
}
