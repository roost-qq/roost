// SPDX-License-Identifier: MPL-2.0
/**
 * Bounded, redacted error summaries for structured logs. Only error
 * name/category, optional code/status and a short redacted summary are kept;
 * user content and raw server echoes are never logged in full.
 */
import { redactSecrets, replaceLoneSurrogates, truncateCodePoints } from "./output.js";

export const ERROR_SUMMARY_LIMIT = 200;
const MAX_CAUSE_DEPTH = 4;
const META_KEYS = ["code", "status", "statusCode"] as const;

function metaValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "boolean") return String(value);
  return undefined;
}

function describeError(error: Error): string {
  const record = error as unknown as Record<string, unknown>;
  const name = typeof error.name === "string" && error.name.length > 0 ? error.name : "Error";
  const meta: string[] = [];
  for (const key of META_KEYS) {
    const value = metaValue(record[key]);
    if (value !== undefined) meta.push(`${key}=${value}`);
  }
  const message = typeof error.message === "string" ? error.message : "";
  const suffix = meta.length > 0 ? `[${meta.join(" ")}]` : "";
  return `${name}${suffix}: ${message}`;
}

/** Redacted, whitespace-collapsed summary of at most 200 Unicode code points. */
export function summarizeError(error: unknown, secrets: readonly string[] = []): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      parts.push(describeError(current));
      current = (current as unknown as Record<string, unknown>).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  if (parts.length === 0) parts.push("UnknownError");
  const raw = parts.join(" <- cause: ");
  const redacted = redactSecrets(raw, secrets).replace(/\s+/g, " ").trim();
  return truncateCodePoints(replaceLoneSurrogates(redacted), ERROR_SUMMARY_LIMIT);
}
