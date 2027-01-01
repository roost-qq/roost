// SPDX-License-Identifier: MPL-2.0
/**
 * Redacted, single-line logging for messages-builtin. Only whitelisted
 * metadata keys are formatted; message content, base64 payloads and signed
 * URLs are never passed in and are additionally masked as a safety net.
 */
export type SafeLogField = string | number | boolean | undefined;
export interface SafeLog {
  (event: string, fields?: Record<string, SafeLogField>): void;
}
const SAFE_KEYS: ReadonlySet<string> = new Set([
  "reason",
  "count",
  "direction",
  "error",
  "mode",
  "removed",
  "deduped",
  "retentionDays",
  "maxEntries",
]);
export function sanitizeLogText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("***");
  }
  out = out.replace(/data:[^\s"'`]+/gi, "[data]");
  out = out.replace(/https?:\/\/[^\s"'`]+/gi, "[url]");
  out = out.replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer ***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***");
  out = out.replace(/[A-Za-z0-9+/=_-]{64,}/g, "[redacted]");
  out = out.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
  out = out.replace(/\s+/g, " ").trim();
  return out.length > 200 ? `${out.slice(0, 200)}...` : out;
}
export function describeError(error: unknown, secrets: readonly string[] = []): string {
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeLogText(message, secrets);
}
function formatField(value: SafeLogField, secrets: readonly string[]): string {
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(sanitizeLogText(value, secrets));
  return String(value);
}
export function createSafeLog(logger: ((line: string) => void) | undefined, secrets: readonly string[]): SafeLog {
  if (!logger) return () => {};
  return (event, fields = {}) => {
    const parts = [`event=${JSON.stringify(sanitizeLogText(event, secrets))}`];
    for (const [key, value] of Object.entries(fields)) {
      if (!SAFE_KEYS.has(key) || value === undefined) continue;
      parts.push(`${key}=${formatField(value, secrets)}`);
    }
    logger(`[messages-builtin] ${parts.join(" ")}`);
  };
}
