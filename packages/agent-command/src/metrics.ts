// SPDX-License-Identifier: MPL-2.0
/**
 * In-memory counters and single-line, redacted structured logging.
 */
import { redactSecrets, replaceLoneSurrogates, truncateCodePoints } from "@roost/agent-core";
export { summarizeError } from "@roost/agent-core";
export type MetricCounter =
  | "received"
  | "triggered"
  | "ignored"
  | "modelCalls"
  | "modelErrors"
  | "replies"
  | "chunks"
  | "sent"
  | "dropped"
  | "rateLimited"
  | "commandHandled"
  | "sendErrors"
  | "sessionErrors"
  | "replyFailed";
export interface MetricsSnapshot {
  received: number;
  triggered: number;
  ignored: number;
  ignoredByReason: Record<string, number>;
  modelCalls: number;
  modelErrors: number;
  replies: number;
  chunks: number;
  sent: number;
  dropped: number;
  rateLimited: number;
  commandHandled: number;
  sendErrors: number;
  sessionErrors: number;
  replyFailed: number;
}
export interface AgentCommandMetrics {
  inc(counter: MetricCounter, by?: number): void;
  incIgnored(reason: string): void;
  snapshot(): MetricsSnapshot;
}
function emptySnapshot(): MetricsSnapshot {
  return {
    received: 0,
    triggered: 0,
    ignored: 0,
    ignoredByReason: {},
    modelCalls: 0,
    modelErrors: 0,
    replies: 0,
    chunks: 0,
    sent: 0,
    dropped: 0,
    rateLimited: 0,
    commandHandled: 0,
    sendErrors: 0,
    sessionErrors: 0,
    replyFailed: 0,
  };
}
export function createMetrics(): AgentCommandMetrics {
  const counters = emptySnapshot();
  return {
    inc(counter, by = 1) {
      counters[counter] += by;
    },
    incIgnored(reason) {
      counters.ignored += 1;
      counters.ignoredByReason[reason] = (counters.ignoredByReason[reason] ?? 0) + 1;
    },
    snapshot() {
      return { ...counters, ignoredByReason: { ...counters.ignoredByReason } };
    },
  };
}
export type LogSink = (event: string, fields?: Record<string, unknown>) => void;
function formatField(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (value === undefined) return "\"undefined\"";
  return JSON.stringify(String(value));
}
export function createLogSink(logger: ((line: string) => void) | undefined, secrets: readonly string[]): LogSink {
  if (!logger) return () => {};
  return (event, fields = {}) => {
    const parts = [`event=${JSON.stringify(event)}`];
    for (const [key, value] of Object.entries(fields)) {
      if (typeof value === "string") {
        const collapsed = replaceLoneSurrogates(redactSecrets(value, secrets).replace(/\s+/g, " "));
        parts.push(`${key}=${formatField(truncateCodePoints(collapsed, 300))}`);
      } else {
        parts.push(`${key}=${formatField(value)}`);
      }
    }
    logger(`[agent-command] ${parts.join(" ")}`);
  };
}
