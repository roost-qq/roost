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

/** Replace the configured API key and common credential shapes with `***`. */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) out = out.split(secret).join("***");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***");
  return out;
}

/** Bound text to `limit` characters, adding an ellipsis when truncated. */
export function truncateSummary(text: string, limit: number = SUMMARY_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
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
