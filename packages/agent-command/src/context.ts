// SPDX-License-Identifier: MPL-2.0
/**
 * Session context helpers: message -> ChatRef/scopeId and prompt assembly.
 */
import type { ChatMessage, ChatRef, ContainerKind, Message, ScopePolicy, SessionEntry } from "@roost/sdk";
import { resolveScopeId } from "@roost/sdk";
function containerKind(message: Message): ContainerKind {
  const type = message.channel?.type;
  if (type === "private") return "dm";
  if (type === "group") return "group";
  return "channel";
}
export function toChatRef(message: Message): ChatRef {
  const kind = containerKind(message);
  const senderId = message.sender?.id;
  return {
    platform: message.platform,
    botAccount: message.botId,
    container: { kind, id: message.channel?.id ?? "" },
    ...(kind === "dm" && senderId ? { peerId: senderId } : {}),
    ...(senderId ? { senderId } : {}),
  };
}
export function resolveMessageScope(message: Message, policy: ScopePolicy = {}): string {
  return resolveScopeId(toChatRef(message), policy);
}
/**
 * Assemble `system` + session history + current input. Session `system`
 * entries are skipped (the configured system prompt is authoritative) and the
 * current user entry is guaranteed to appear exactly once at the end.
 * `options.sourceContext` is emitted as a separate `system` message right
 * before the current user turn (an independent context block, not mixed into
 * user content): session storage keeps the raw content and history entries
 * are never annotated with the current turn's source.
 */
export interface ChatContextOptions {
  sourceContext?: string;
}

function normalizeSourceContext(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function shouldPrependContext(input: { entry: SessionEntry; isCurrent: boolean; sourceContext: string }): boolean {
  if (!input.isCurrent) return false;
  if (input.entry.role !== "user") return false;
  return input.sourceContext.length > 0;
}

function appendHistoryEntry(input: {
  messages: ChatMessage[];
  entry: SessionEntry;
  isCurrent: boolean;
  sourceContext: string;
}): void {
  if (shouldPrependContext({ entry: input.entry, isCurrent: input.isCurrent, sourceContext: input.sourceContext })) {
    input.messages.push({ role: "system", content: input.sourceContext });
  }
  input.messages.push({ role: input.entry.role, content: input.entry.content });
}

export function buildChatMessages(
  systemPrompt: string,
  history: readonly SessionEntry[],
  currentEntry?: SessionEntry,
  options: ChatContextOptions = {},
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (systemPrompt.trim().length > 0) messages.push({ role: "system", content: systemPrompt });
  const normal = history.filter((entry) => entry.role !== "system");
  const entries = [...normal];
  if (currentEntry && !entries.some((entry) => entry.id === currentEntry.id)) entries.push(currentEntry);
  const sourceContext = normalizeSourceContext(options.sourceContext);
  for (const entry of entries) {
    appendHistoryEntry({
      messages,
      entry,
      isCurrent: currentEntry !== undefined && entry.id === currentEntry.id,
      sourceContext,
    });
  }
  return messages;
}

/** Per-field length cap for source context fields (untrusted platform data). */
export const SOURCE_FIELD_MAX = 64;
const SOURCE_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const SOURCE_TOKEN_RE =
  /\{(platform|channelType|channelId|senderId|senderRole|botId|messageId|modality|inputKind)\}/g;

/** Strip control chars/newlines, trim and cap a source field; never throws. */
export function sanitizeSourceField(input: { value: unknown; maxLen?: number }): string {
  if (typeof input.value !== "string") return "";
  const cleaned = input.value.replace(SOURCE_CONTROL_CHARS_RE, "").trim();
  const maxLen = input.maxLen ?? SOURCE_FIELD_MAX;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function reservedSourceField(input: { raw: string; fallback: string }): string {
  return input.raw.length > 0 ? input.raw : input.fallback;
}

function sourceFieldsOf(message: Message): Record<string, string> {
  const m = (typeof message === "object" && message !== null ? message : {}) as Partial<Message> & Record<string, unknown>;
  const channel = (typeof m.channel === "object" && m.channel !== null ? m.channel : {}) as Partial<Message["channel"]>;
  const sender = (typeof m.sender === "object" && m.sender !== null ? m.sender : {}) as Partial<Message["sender"]>;
  // Reserved extension fields (task §1.9): default to "text" so 0.1 stays
  // text-only while future modalities flow through without core changes.
  return {
    platform: sanitizeSourceField({ value: m.platform }),
    channelType: sanitizeSourceField({ value: channel.type }),
    channelId: sanitizeSourceField({ value: channel.id }),
    senderId: sanitizeSourceField({ value: sender.id }),
    senderRole: sanitizeSourceField({ value: sender.role }),
    botId: sanitizeSourceField({ value: m.botId }),
    messageId: sanitizeSourceField({ value: m.id }),
    modality: reservedSourceField({ raw: sanitizeSourceField({ value: m.modality }), fallback: "text" }),
    inputKind: reservedSourceField({ raw: sanitizeSourceField({ value: m.inputKind }), fallback: "text" }),
  };
}

/**
 * Render the platform-neutral current-message source context from the
 * configured single-line template. Unknown tokens stay literal; missing
 * fields render empty (modality/inputKind default to "text"); every field is
 * control-char-stripped and length-capped so the block can never be broken
 * out of or grown unbounded.
 */
export function buildSourceContext(input: { message: Message; template: string }): string {
  const fields = sourceFieldsOf(input.message);
  return input.template.replace(SOURCE_TOKEN_RE, (token, key: string) => fields[key] ?? token);
}
