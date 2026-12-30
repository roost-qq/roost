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
 */
export function buildChatMessages(
  systemPrompt: string,
  history: readonly SessionEntry[],
  currentEntry?: SessionEntry,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (systemPrompt.trim().length > 0) messages.push({ role: "system", content: systemPrompt });
  const normal = history.filter((entry) => entry.role !== "system");
  const entries = [...normal];
  if (currentEntry && !entries.some((entry) => entry.id === currentEntry.id)) entries.push(currentEntry);
  for (const entry of entries) {
    messages.push({ role: entry.role, content: entry.content });
  }
  return messages;
}
