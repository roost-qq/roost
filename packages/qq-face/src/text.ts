// SPDX-License-Identifier: MPL-2.0
/**
 * Outbound text sanitization shared by the QQ face planner and media helpers.
 */
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const SURROGATE_RE = /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g;

/** Accept `{ text }` (repository convention) or a bare string; anything else is empty. */
export function readTextInput(input: unknown): string {
  if (typeof input === "string") return input;
  if (input === null) return "";
  if (typeof input !== "object") return "";
  const text = (input as { text?: unknown }).text;
  return typeof text === "string" ? text : "";
}

function replaceLoneSurrogate(_whole: string, pair?: string): string {
  return pair ?? "\uFFFD";
}

/**
 * Sanitize untrusted outbound text: normalize CR/CRLF to LF, drop C0/C1
 * control characters (including legacy `0x14`) except TAB/LF, and replace
 * lone UTF-16 surrogates with U+FFFD.
 */
export function sanitizeOutboundText(input: { text: string } | string): string {
  const raw = readTextInput(input);
  if (raw.length === 0) return "";
  return raw.replace(/\r\n?/g, "\n").replace(CONTROL_RE, "").replace(SURROGATE_RE, replaceLoneSurrogate);
}
