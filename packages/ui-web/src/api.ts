// SPDX-License-Identifier: MPL-2.0
/**
 * HTTP API payload validation and redacted response builders.
 * Request bodies are fail-closed: unknown/privileged fields (e.g. `role`) are
 * rejected, strings are bounded and control characters are rejected.
 */
import { parseIdentity } from "@roost/sdk";
import type { RoostRuntime } from "@roost/runtime";
import { UiWebError } from "./errors.js";

export const MAX_TEXT_LENGTH = 4000;
export const MAX_ID_LENGTH = 128;
export const MAX_BODY_BYTES = 64 * 1024;

export interface ChatMessageInput {
  text: string;
  channelId?: string;
  senderId?: string;
}

export const CHAT_MESSAGE_FIELDS = new Set(["text", "channelId", "senderId"]);
const RESET_FIELDS = new Set<string>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownFields(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new UiWebError("ROOST-E-WEB-003", `unknown request field: ${key}`);
    }
  }
}

/** Control characters other than tab (U+0009) and LF (U+000A) are rejected. */
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function hasControlChar(text: string): boolean {
  return CONTROL_CHAR_PATTERN.test(text);
}

function boundedText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new UiWebError("ROOST-E-WEB-003", `${label} must be a non-empty string`);
  }
  if (value.length > max) {
    throw new UiWebError("ROOST-E-WEB-003", `${label} exceeds maximum length of ${max}`);
  }
  if (hasControlChar(value)) {
    throw new UiWebError("ROOST-E-WEB-003", `${label} must not contain control characters`);
  }
  return value;
}

function optionalId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  const id = boundedText(value, label, MAX_ID_LENGTH);
  if (parseIdentity(id) === undefined) {
    throw new UiWebError("ROOST-E-WEB-003", `${label} must be a plain id or platform:id identity`);
  }
  return id;
}

/** Validates the POST /api/v1/chat/messages body. `role` is never accepted. */
export function parseChatMessageBody(body: unknown): ChatMessageInput {
  if (!isRecord(body)) throw new UiWebError("ROOST-E-WEB-003", "request body must be a JSON object");
  rejectUnknownFields(body, CHAT_MESSAGE_FIELDS);
  const text = boundedText(body.text, "text", MAX_TEXT_LENGTH).trim();
  if (text.length === 0) throw new UiWebError("ROOST-E-WEB-003", "text must not be blank");
  return {
    text,
    channelId: optionalId(body.channelId, "channelId"),
    senderId: optionalId(body.senderId, "senderId"),
  };
}

export function parseResetBody(body: unknown): void {
  if (body === undefined) return;
  if (!isRecord(body)) throw new UiWebError("ROOST-E-WEB-003", "request body must be a JSON object");
  rejectUnknownFields(body, RESET_FIELDS);
}

export interface ChatDelivery {
  id: string;
  channelId: string;
}

/** Sends a validated message through the runtime local bridge (same kernel as chat). */
export function deliverChatMessage(runtime: RoostRuntime, input: ChatMessageInput): ChatDelivery {
  const id = runtime.local!.send({
    text: input.text,
    channel: input.channelId === undefined ? undefined : { id: input.channelId, type: "private" },
    sender: input.senderId === undefined ? undefined : { id: input.senderId },
  });
  return { id, channelId: input.channelId ?? "local" };
}

export function statusPayload(runtime: RoostRuntime, serverMode: "web" | "sandbox"): Record<string, unknown> {
  const status = runtime.status();
  return {
    ok: true,
    serverMode,
    mode: status.mode,
    state: status.state,
    model: status.summary.model,
    dataDir: status.summary.dataDir,
    adapters: [...status.adapters],
    fibers: [...status.fibers],
    modules: [...status.summary.modules],
    owners: status.summary.owners,
    admins: status.summary.admins,
  };
}

export function registryPayload(): Record<string, unknown> {
  return {
    ok: true,
    uiApi: 1,
    entries: [
      {
        id: "ui-web",
        kind: "ui",
        version: "0.1.0",
        pages: [
          { path: "/", title: "对话", entry: "/assets/app.js" },
          { path: "/sandbox.html", title: "沙箱", entry: "/assets/sandbox.js" },
        ],
        panels: ["chat", "status", "events", "scenarios"],
      },
    ],
  };
}
