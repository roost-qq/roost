// SPDX-License-Identifier: MPL-2.0
/**
 * Pure trigger routing for inbound messages.
 *
 * Priority (highest first):
 *   recognized command > group-off gate > explicit prefix > @mention > keyword
 *   > private direct > group passthrough ("always").
 * Each trigger strips its prefix/keyword at most once and keeps the body.
 */
import type { Message } from "@roost/sdk";
import type { ResolvedTriggerConfig, TriggerConfig } from "./config.js";
export const KNOWN_COMMANDS = ["reset", "new", "status", "on", "off", "help"] as const;
export type TriggerReason =
  | "command"
  | "prefix"
  | "mention"
  | "keyword"
  | "private"
  | "passthrough"
  | "none"
  | "self"
  | "group-off";
export interface TriggerResult {
  triggered: boolean;
  reason: TriggerReason;
  content: string;
}
export interface BotIdentity {
  id?: string;
}
interface TriggerInput {
  message: Message;
  trigger: ResolvedTriggerConfig;
  botIdentity?: BotIdentity;
  text: string;
}
type Resolver = (input: TriggerInput) => TriggerResult | undefined;
const DEFAULT_TRIGGER: ResolvedTriggerConfig = {
  prefixes: ["!"],
  mention: true,
  keywords: [],
  privateDirect: true,
  groupPassthrough: "mention",
  mentionPlatforms: ["qq-official"],
};
function normalizeTrigger(trigger: Partial<TriggerConfig> = {}): ResolvedTriggerConfig {
  return {
    prefixes: trigger.prefixes ?? DEFAULT_TRIGGER.prefixes,
    mention: trigger.mention ?? DEFAULT_TRIGGER.mention,
    keywords: trigger.keywords ?? DEFAULT_TRIGGER.keywords,
    privateDirect: trigger.privateDirect ?? DEFAULT_TRIGGER.privateDirect,
    groupPassthrough: trigger.groupPassthrough ?? DEFAULT_TRIGGER.groupPassthrough,
    mentionPlatforms: trigger.mentionPlatforms ?? DEFAULT_TRIGGER.mentionPlatforms,
  };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function segmentText(segment: unknown): string {
  if (!isRecord(segment)) return "";
  if (segment.type !== "text" && segment.type !== "markdown") return "";
  return typeof segment.text === "string" ? segment.text : "";
}
/** Extract concatenated text from inbound text/markdown segments. */
export function extractMessageText(message: Message): string {
  const segments = Array.isArray(message.segments) ? message.segments : [];
  return segments.map(segmentText).join("");
}
function isSelfMessage(message: Message, botIdentity?: BotIdentity): boolean {
  const senderId = message.sender?.id;
  if (typeof senderId !== "string") return false;
  if (senderId.length === 0) return false;
  if (senderId === message.botId) return true;
  if (senderId === "bot") return true;
  return senderId === botIdentity?.id;
}
function parseCommandName(trimmed: string): string | undefined {
  if (!trimmed.startsWith("/")) return undefined;
  const match = /^\/([A-Za-z]+)(?:\s|$)/.exec(trimmed);
  if (!match) return undefined;
  const name = match[1]!.toLowerCase();
  return (KNOWN_COMMANDS as readonly string[]).includes(name) ? name : undefined;
}
function isBotMentionSegment(segment: unknown, botId: string): boolean {
  if (!isRecord(segment)) return false;
  if (segment.type !== "mention") return false;
  const userId = segment.userId;
  if (typeof userId !== "string") return false;
  return userId.length > 0 && userId === botId;
}
function hasBotMention(message: Message, botIdentity?: BotIdentity): boolean {
  const botId = botIdentity?.id || message.botId;
  const segments = Array.isArray(message.segments) ? message.segments : [];
  return segments.some((segment) => isBotMentionSegment(segment, botId));
}
function isImplicitMentionPlatform(message: Message, trigger: ResolvedTriggerConfig): boolean {
  if (message.channel?.type !== "group") return false;
  return trigger.mentionPlatforms.includes(message.platform);
}
function findPrefix(text: string, prefixes: readonly string[]): string | undefined {
  return prefixes.find((prefix) => prefix.length > 0 && text.startsWith(prefix));
}
function matchPrefix(input: TriggerInput): { rest: string } | undefined {
  const prefix = findPrefix(input.text, input.trigger.prefixes);
  if (prefix === undefined) return undefined;
  return { rest: input.text.slice(prefix.length).trimStart() };
}
function findKeyword(text: string, keywords: readonly string[]): string | undefined {
  const lower = text.toLowerCase();
  return keywords.find((keyword) => keyword.length > 0 && lower.includes(keyword.toLowerCase()));
}
function matchKeyword(input: TriggerInput): { rest: string } | undefined {
  const keyword = findKeyword(input.text, input.trigger.keywords);
  if (keyword === undefined) return undefined;
  const index = input.text.toLowerCase().indexOf(keyword.toLowerCase());
  const rest = `${input.text.slice(0, index)}${input.text.slice(index + keyword.length)}`.trim();
  return { rest };
}
function resolveCommand(input: TriggerInput): TriggerResult | undefined {
  if (parseCommandName(input.text) === undefined) return undefined;
  return { triggered: true, reason: "command", content: input.text };
}
function isPrivateChat(message: Message): boolean {
  return message.channel?.type === "private";
}
function resolveGroupGate(input: TriggerInput): TriggerResult | undefined {
  if (isPrivateChat(input.message)) return undefined;
  if (input.trigger.groupPassthrough !== "off") return undefined;
  return { triggered: false, reason: "group-off", content: "" };
}
function resolvePrefix(input: TriggerInput): TriggerResult | undefined {
  const matched = matchPrefix(input);
  if (!matched) return undefined;
  return { triggered: true, reason: "prefix", content: matched.rest };
}
function resolveMention(input: TriggerInput): TriggerResult | undefined {
  if (!input.trigger.mention) return undefined;
  const explicit = hasBotMention(input.message, input.botIdentity);
  const implicit = isImplicitMentionPlatform(input.message, input.trigger);
  if (!explicit && !implicit) return undefined;
  return { triggered: true, reason: "mention", content: input.text };
}
function resolveKeyword(input: TriggerInput): TriggerResult | undefined {
  const matched = matchKeyword(input);
  if (!matched) return undefined;
  return { triggered: true, reason: "keyword", content: matched.rest };
}
function privateResult(input: TriggerInput): TriggerResult {
  if (!input.trigger.privateDirect) return { triggered: false, reason: "none", content: "" };
  return { triggered: true, reason: "private", content: input.text };
}
function groupResult(input: TriggerInput): TriggerResult {
  if (input.trigger.groupPassthrough === "always") {
    return { triggered: true, reason: "passthrough", content: input.text };
  }
  return { triggered: false, reason: "none", content: "" };
}
function resolveDirect(input: TriggerInput): TriggerResult {
  if (isPrivateChat(input.message)) return privateResult(input);
  return groupResult(input);
}
const RESOLVERS: readonly Resolver[] = [
  resolveCommand,
  resolveGroupGate,
  resolvePrefix,
  resolveMention,
  resolveKeyword,
];
export function decideTrigger(
  message: Message,
  triggerConfig: Partial<TriggerConfig> = {},
  botIdentity?: BotIdentity,
): TriggerResult {
  const trigger = normalizeTrigger(triggerConfig);
  if (isSelfMessage(message, botIdentity)) return { triggered: false, reason: "self", content: "" };
  const input: TriggerInput = {
    message,
    trigger,
    botIdentity,
    text: extractMessageText(message).trim(),
  };
  for (const resolver of RESOLVERS) {
    const result = resolver(input);
    if (result !== undefined) return result;
  }
  return resolveDirect(input);
}
