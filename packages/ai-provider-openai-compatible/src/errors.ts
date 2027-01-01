// SPDX-License-Identifier: MPL-2.0
/**
 * Error model, secret redaction and HTTP retry classification for the
 * OpenAI-compatible provider.
 */

export const ERROR_PREFIX = "ai-provider-openai-compatible";
export const SUMMARY_LIMIT = 300;

export type OpenAiCompatibleErrorCode = "config" | "aborted" | "timeout" | "network" | "http" | "parse";

export interface OpenAiCompatibleErrorOptions {
  code: OpenAiCompatibleErrorCode;
  status?: number;
  retryable: boolean;
  attempts?: number;
  cause?: unknown;
}

/** Readable provider error; messages are always redacted and bounded. */
export class OpenAiCompatibleError extends Error {
  readonly code: OpenAiCompatibleErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  readonly attempts?: number;

  constructor(message: string, options: OpenAiCompatibleErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OpenAiCompatibleError";
    this.code = options.code;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.attempts !== undefined) this.attempts = options.attempts;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseError(detail: string): OpenAiCompatibleError {
  return new OpenAiCompatibleError(`${ERROR_PREFIX}: invalid response: ${detail}`, {
    code: "parse",
    retryable: false,
  });
}

/** Replace configured secrets and common credential shapes with `***`. */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) out = out.split(secret).join("***");
  }
  // Task 044: multimodal payloads must never leak through any error surface
  // (R-009): strip self-contained data URLs (base64 image bytes) first so a
  // server echo of the request body is reduced to a bounded placeholder.
  out = out.replace(DATA_URL_PATTERN, "data:***redacted***");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
  out = out.replace(/\bBasic\s+[A-Za-z0-9._~+/=-]+/gi, "Basic ***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***");
  // Structured responses first: quoted credential keys with quoted values must
  // keep their JSON shape while the whole value is masked.
  out = out.replace(QUOTED_JSON_CREDENTIAL_PATTERN, "$1$2$1$3$4***$4");
  // Cookie-style fields: every continuation field after `cookie=` is
  // credential-bearing, so mask the entire remaining value on the line.
  out = out.replace(COOKIE_VALUE_PATTERN, "$1$2***");
  out = out.replace(CREDENTIAL_KEY_VALUE_PATTERN, "$1$2***");
  return out;
}

const DATA_URL_PATTERN = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{64,}/gi;

const CREDENTIAL_KEY_NAMES =
  "api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|key|authorization|proxy-authorization|cookie";

const QUOTED_JSON_CREDENTIAL_PATTERN = new RegExp(
  `(["'])(${CREDENTIAL_KEY_NAMES})\\1(\\s*:\\s*)(["'])(?:\\\\.|(?!\\4).)*?\\4`,
  "gi",
);

const COOKIE_VALUE_PATTERN = new RegExp(`(\\bcookie)(\\s*[=:]\\s*)([^\\r\\n]*)`, "gi");

const CREDENTIAL_KEY_VALUE_PATTERN = new RegExp(
  `\\b(${CREDENTIAL_KEY_NAMES})(\\s*[=:]\\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic)\\s+[^\\s&;,}"']+|[^\\s&;,}"']+)`,
  "gi",
);

/** Error names that may pass through sanitization verbatim; anything else becomes `Error`. */
const KNOWN_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
  "DOMException",
  "AbortError",
  "OpenAiCompatibleError",
]);

const MAX_CAUSE_DEPTH = 5;

function causeText(cause: unknown): string {
  if (typeof cause === "string") return cause;
  try {
    return String(cause);
  } catch {
    return "unknown cause";
  }
}

/**
 * Build a detached, redacted copy of an error cause chain so the original
 * (possibly secret-bearing) error objects are never retained.
 */
export function sanitizeCause(cause: unknown, summarize: (text: string) => string, depth = 0): Error | undefined {
  if (cause === undefined || depth >= MAX_CAUSE_DEPTH) return undefined;
  if (!(cause instanceof Error)) return new Error(summarize(causeText(cause)));
  const nested = sanitizeCause((cause as { cause?: unknown }).cause, summarize, depth + 1);
  const copy = new Error(summarize(cause.message), nested === undefined ? undefined : { cause: nested });
  copy.name = KNOWN_ERROR_NAMES.has(cause.name) ? cause.name : "Error";
  return copy;
}

/** Matches a full UTF-16 surrogate pair (high followed by low). */
const SURROGATE_PAIR_PATTERN = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;

/** Bound text to `limit` characters, adding an ellipsis when truncated. */
export function truncateSummary(text: string, limit: number = SUMMARY_LIMIT): string {
  if (text.length <= limit) return text;
  const cut = Math.max(0, limit - 3);
  if (cut === 0) return "...";
  // Back off one code unit when the cut would split a surrogate pair.
  if (SURROGATE_PAIR_PATTERN.test(text.slice(cut - 1, cut + 1))) return `${text.slice(0, cut - 1)}...`;
  return `${text.slice(0, cut)}...`;
}

function nonEmptyString(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

function pickMessage(value: unknown): string {
  if (!isRecord(value)) return "";
  return nonEmptyString(value.message);
}

function summarizeErrorValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!isRecord(value)) return "";
  const direct = nonEmptyString(value.error);
  if (direct.length > 0) return direct;
  const nested = isRecord(value.error) ? pickMessage(value.error) : "";
  if (nested.length > 0) return nested;
  return pickMessage(value);
}

/** Extract a provider error summary: prefer `error.message`, then raw text. */
export function extractErrorSummary(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) return "(empty body)";
  try {
    const summary = summarizeErrorValue(JSON.parse(trimmed));
    return summary.length > 0 ? summary : trimmed;
  } catch {
    return trimmed;
  }
}

/** Extract a summary from an already parsed error value (e.g. a stream error object). */
export function summarizeErrorValueForStream(value: unknown): string {
  const summary = summarizeErrorValue(value);
  if (summary.length > 0) return summary;
  if (typeof value === "string") return value.trim();
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429]);

/** Retryable HTTP statuses: 408, 409, 425, 429 and all 5xx. */
export function isRetryableStatus(status: number): boolean {
  if (RETRYABLE_STATUSES.has(status)) return true;
  return status >= 500;
}

const SECONDS_PATTERN = /^\d+(?:\.\d+)?$/;
const IMF_FIXDATE_PATTERN = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE_PATTERN = /^[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE_PATTERN = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;

function parseDelaySeconds(value: string): number | undefined {
  if (!SECONDS_PATTERN.test(value)) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return undefined;
  return Math.max(0, Math.round(seconds * 1000));
}

function parseHttpDate(value: string, now: () => number): number | undefined {
  const shaped =
    IMF_FIXDATE_PATTERN.test(value) || RFC850_DATE_PATTERN.test(value) || ASCTIME_DATE_PATTERN.test(value);
  if (!shaped) return undefined;
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return undefined;
  return Math.max(0, timestamp - now());
}

/**
 * Parse a `Retry-After` header (delay-seconds or HTTP-date) into milliseconds.
 * Returns undefined when the header is absent or malformed.
 */
export function parseRetryAfterMs(value: string | null | undefined, now: () => number): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = parseDelaySeconds(trimmed);
  if (seconds !== undefined) return seconds;
  return parseHttpDate(trimmed, now);
}
