// SPDX-License-Identifier: MPL-2.0
/**
 * Configuration schema, defaults and validation for `@roost/agent-command`.
 */
import { CONTRACTS, type ScopePolicy } from "@roost/sdk";
export type GroupPassthrough = "off" | "mention" | "always";
export type OutputFormat = "plain" | "markdown";
export interface TriggerConfig {
  prefixes?: string[];
  mention?: boolean;
  keywords?: string[];
  privateDirect?: boolean;
  groupPassthrough?: GroupPassthrough;
  mentionPlatforms?: string[];
}
export interface AccessConfig {
  owners?: string[];
  admins?: string[];
  whitelist?: { users?: string[]; groups?: string[] };
  blacklist?: { users?: string[]; groups?: string[] };
}
export interface OutputConfig {
  format?: OutputFormat;
  maxTextLen?: number;
  quote?: boolean;
  minIntervalMs?: number;
  maxReplyChars?: number;
}
/** Current-message source context block: on/off and template override. */
export interface SourceContextConfig {
  enabled?: boolean;
  template?: string;
}

/**
 * Inbound attachment handling (task 044): resolution is delegated to the
 * platform `attachments.resolve@1` service; the agent only bounds how many
 * attachments may reach the model per turn. Counts/budgets are documented
 * constants with safe defaults (see README).
 */
export interface AttachmentsConfig {
  enabled?: boolean;
  maxImages?: number;
  maxFileTexts?: number;
  /** Prompt budget per extracted file text, in code points. */
  maxFileTextChars?: number;
  /** Accumulated declared-size budget for resolved attachments, in bytes. */
  maxTotalBytes?: number;
}
export interface AgentCommandConfig {
  aiService?: string;
  sessionService?: string;
  adapterService?: string;
  capabilitiesService?: string;
  systemPrompt?: string;
  maxMessages?: number;
  maxChars?: number;
  model?: string;
  stream?: boolean;
  emptyReply?: string;
  errorReply?: string;
  allowSelfReset?: boolean;
  groupDefaultEnabled?: boolean;
  namespace?: string;
  trigger?: TriggerConfig;
  access?: AccessConfig;
  output?: OutputConfig;
  sourceContext?: SourceContextConfig;
  attachments?: AttachmentsConfig;
  logger?: (line: string) => void;
  secrets?: string[];
  scopePolicy?: ScopePolicy;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  uuid?: () => string;
}
export interface ResolvedTriggerConfig {
  prefixes: string[];
  mention: boolean;
  keywords: string[];
  privateDirect: boolean;
  groupPassthrough: GroupPassthrough;
  mentionPlatforms: string[];
}
export interface ResolvedAccessConfig {
  owners: string[];
  admins: string[];
  whitelist: { users: string[]; groups: string[] };
  blacklist: { users: string[]; groups: string[] };
}
export interface ResolvedSourceContextConfig {
  enabled: boolean;
  template: string;
}

export interface ResolvedAttachmentsConfig {
  enabled: boolean;
  maxImages: number;
  maxFileTexts: number;
  maxFileTextChars: number;
  maxTotalBytes: number;
}

export const DEFAULT_ATTACHMENT_MAX_IMAGES = 4;
export const DEFAULT_ATTACHMENT_MAX_FILE_TEXTS = 2;
export const DEFAULT_ATTACHMENT_MAX_FILE_TEXT_CHARS = 16_000;
export const DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES = 10 * 1024 * 1024;
export interface ResolvedOutputConfig {
  format: OutputFormat;
  maxTextLen?: number;
  quote: boolean;
  minIntervalMs: number;
  maxReplyChars: number;
}
export interface ResolvedConfig {
  aiService: string;
  sessionService: string;
  adapterService?: string;
  capabilitiesService?: string;
  systemPrompt: string;
  maxMessages: number;
  maxChars: number;
  model?: string;
  stream: boolean;
  emptyReply: string;
  errorReply: string;
  allowSelfReset: boolean;
  groupDefaultEnabled: boolean;
  namespace: string;
  trigger: ResolvedTriggerConfig;
  access: ResolvedAccessConfig;
  output: ResolvedOutputConfig;
  sourceContext: ResolvedSourceContextConfig;
  attachments: ResolvedAttachmentsConfig;
  logger?: (line: string) => void;
  secrets: string[];
  scopePolicy: ScopePolicy;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  uuid: () => string;
}
export const DEFAULT_SYSTEM_PROMPT =
  "你是 Roost 机器人，回答简洁、准确、有帮助。要表达系统表情时，可在正文中使用【表情: 名称】（如【表情: 微笑】），仅使用对方消息中出现过的表情名。";
export const DEFAULT_ERROR_REPLY = "抱歉，模型调用失败，请稍后再试。";
/**
 * Default platform-neutral current-message source context. Single line;
 * supported tokens: {platform} {channelType} {channelId} {senderId}
 * {senderRole} {botId} {messageId} {modality} {inputKind}; every field is
 * sanitized (C0/C1 controls, line/paragraph separators, bidi and zero-width
 * characters, lone surrogates stripped) and code-point-capped before
 * substitution, and modality/inputKind default to "text" (reserved input
 * surface, task §1.9).
 */
export const DEFAULT_SOURCE_CONTEXT_TEMPLATE =
  "[context] platform={platform} session={channelType}:{channelId} sender={senderId} bot={botId} modality={modality}";
interface ArraySpec {
  value: unknown;
  field: string;
  fallback: string[];
}
interface BoolSpec {
  value: unknown;
  field: string;
  fallback: boolean;
}
interface StringSpec {
  value: unknown;
  field: string;
  fallback: string;
}
interface IntSpec {
  value: unknown;
  field: string;
  fallback: number;
  min: number;
}
interface FieldSpec {
  value: unknown;
  field: string;
}
function fail(message: string): never {
  throw new Error(`agent-command: ${message}`);
}
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
function stringArray(spec: ArraySpec): string[] {
  if (spec.value === undefined) return [...spec.fallback];
  if (!isStringArray(spec.value)) fail(`${spec.field} must be an array of strings`);
  return spec.value.filter((item) => item.length > 0);
}
function boolValue(spec: BoolSpec): boolean {
  if (spec.value === undefined) return spec.fallback;
  if (typeof spec.value !== "boolean") fail(`${spec.field} must be a boolean`);
  return spec.value;
}
function stringValue(spec: StringSpec): string {
  if (spec.value === undefined) return spec.fallback;
  if (typeof spec.value !== "string") fail(`${spec.field} must be a string`);
  return spec.value;
}
function optionalString(spec: FieldSpec): string | undefined {
  if (spec.value === undefined) return undefined;
  if (typeof spec.value !== "string") fail(`${spec.field} must be a string`);
  return spec.value;
}
function intValue(spec: IntSpec): number {
  const value = spec.value;
  if (value === undefined) return spec.fallback;
  if (typeof value !== "number") fail(`${spec.field} must be an integer >= ${spec.min}`);
  if (!Number.isInteger(value)) fail(`${spec.field} must be an integer >= ${spec.min}`);
  if (value < spec.min) fail(`${spec.field} must be an integer >= ${spec.min}`);
  return value;
}
function objectValue(spec: FieldSpec): Record<string, unknown> {
  const value = spec.value;
  if (value === undefined) return {};
  if (typeof value !== "object") fail(`${spec.field} must be an object`);
  if (value === null) fail(`${spec.field} must be an object`);
  if (Array.isArray(value)) fail(`${spec.field} must be an object`);
  return value as Record<string, unknown>;
}
function listObject(spec: FieldSpec): { users: string[]; groups: string[] } {
  const raw = objectValue(spec);
  return {
    users: stringArray({ value: raw.users, field: `${spec.field}.users`, fallback: [] }),
    groups: stringArray({ value: raw.groups, field: `${spec.field}.groups`, fallback: [] }),
  };
}
const PASSTHROUGH_VALUES: readonly string[] = ["off", "mention", "always"];
function resolveTrigger(value: unknown): ResolvedTriggerConfig {
  const raw = objectValue({ value, field: "trigger" });
  const passthrough = raw.groupPassthrough ?? "mention";
  if (!PASSTHROUGH_VALUES.includes(String(passthrough))) {
    fail('trigger.groupPassthrough must be "off", "mention" or "always"');
  }
  const prefixes = stringArray({ value: raw.prefixes, field: "trigger.prefixes", fallback: ["!"] });
  if (prefixes.some((prefix) => prefix.length === 0)) fail("trigger.prefixes must not contain empty strings");
  return {
    prefixes,
    mention: boolValue({ value: raw.mention, field: "trigger.mention", fallback: true }),
    keywords: stringArray({ value: raw.keywords, field: "trigger.keywords", fallback: [] }),
    privateDirect: boolValue({ value: raw.privateDirect, field: "trigger.privateDirect", fallback: true }),
    groupPassthrough: passthrough as GroupPassthrough,
    mentionPlatforms: stringArray({
      value: raw.mentionPlatforms,
      field: "trigger.mentionPlatforms",
      fallback: ["qq-official"],
    }),
  };
}
function resolveAccess(value: unknown): ResolvedAccessConfig {
  const raw = objectValue({ value, field: "access" });
  return {
    owners: stringArray({ value: raw.owners, field: "access.owners", fallback: [] }),
    admins: stringArray({ value: raw.admins, field: "access.admins", fallback: [] }),
    whitelist: listObject({ value: raw.whitelist, field: "access.whitelist" }),
    blacklist: listObject({ value: raw.blacklist, field: "access.blacklist" }),
  };
}
function resolveSourceContext(value: unknown): ResolvedSourceContextConfig {
  const raw = objectValue({ value, field: "sourceContext" });
  const template = stringValue({
    value: raw.template,
    field: "sourceContext.template",
    fallback: DEFAULT_SOURCE_CONTEXT_TEMPLATE,
  });
  if (/[\r\n]/.test(template)) fail("sourceContext.template must be a single line without line breaks");
  return {
    enabled: boolValue({ value: raw.enabled, field: "sourceContext.enabled", fallback: true }),
    template,
  };
}
function resolveAttachments(value: unknown): ResolvedAttachmentsConfig {
  const raw = objectValue({ value, field: "attachments" });
  return {
    enabled: boolValue({ value: raw.enabled, field: "attachments.enabled", fallback: true }),
    maxImages: intValue({ value: raw.maxImages, field: "attachments.maxImages", fallback: DEFAULT_ATTACHMENT_MAX_IMAGES, min: 0 }),
    maxFileTexts: intValue({ value: raw.maxFileTexts, field: "attachments.maxFileTexts", fallback: DEFAULT_ATTACHMENT_MAX_FILE_TEXTS, min: 0 }),
    maxFileTextChars: intValue({ value: raw.maxFileTextChars, field: "attachments.maxFileTextChars", fallback: DEFAULT_ATTACHMENT_MAX_FILE_TEXT_CHARS, min: 1 }),
    maxTotalBytes: intValue({ value: raw.maxTotalBytes, field: "attachments.maxTotalBytes", fallback: DEFAULT_ATTACHMENT_MAX_TOTAL_BYTES, min: 1 }),
  };
}

function resolveOutput(value: unknown): ResolvedOutputConfig {
  const raw = objectValue({ value, field: "output" });
  const format = raw.format ?? "plain";
  if (format !== "plain" && format !== "markdown") fail('output.format must be "plain" or "markdown"');
  const maxTextLen = raw.maxTextLen === undefined
    ? undefined
    : intValue({ value: raw.maxTextLen, field: "output.maxTextLen", fallback: 0, min: 1 });
  return {
    format,
    ...(maxTextLen === undefined ? {} : { maxTextLen }),
    quote: boolValue({ value: raw.quote, field: "output.quote", fallback: false }),
    minIntervalMs: intValue({ value: raw.minIntervalMs, field: "output.minIntervalMs", fallback: 0, min: 0 }),
    maxReplyChars: intValue({ value: raw.maxReplyChars, field: "output.maxReplyChars", fallback: 10000, min: 1 }),
  };
}
function createUuid(): () => string {
  let counter = 0;
  return () => {
    const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (cryptoLike && typeof cryptoLike.randomUUID === "function") return cryptoLike.randomUUID();
    counter += 1;
    return `ac-${Date.now().toString(36)}-${counter.toString(36)}`;
  };
}
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
function resolveServices(config: AgentCommandConfig): Pick<
  ResolvedConfig,
  "aiService" | "sessionService" | "adapterService" | "capabilitiesService" | "model"
> {
  const adapterService = optionalString({ value: config.adapterService, field: "adapterService" });
  const capabilitiesService = optionalString({ value: config.capabilitiesService, field: "capabilitiesService" });
  const model = optionalString({ value: config.model, field: "model" });
  return {
    aiService: stringValue({ value: config.aiService, field: "aiService", fallback: CONTRACTS.aiChat }),
    sessionService: stringValue({ value: config.sessionService, field: "sessionService", fallback: CONTRACTS.session }),
    ...(adapterService === undefined ? {} : { adapterService }),
    ...(capabilitiesService === undefined ? {} : { capabilitiesService }),
    ...(model === undefined ? {} : { model }),
  };
}
function resolveBehavior(config: AgentCommandConfig): Pick<
  ResolvedConfig,
  | "systemPrompt"
  | "maxMessages"
  | "maxChars"
  | "stream"
  | "emptyReply"
  | "errorReply"
  | "allowSelfReset"
  | "groupDefaultEnabled"
  | "namespace"
  | "trigger"
  | "access"
  | "output"
  | "sourceContext"
  | "attachments"
> {
  return {
    systemPrompt: stringValue({ value: config.systemPrompt, field: "systemPrompt", fallback: DEFAULT_SYSTEM_PROMPT }),
    maxMessages: intValue({ value: config.maxMessages, field: "maxMessages", fallback: 40, min: 0 }),
    maxChars: intValue({ value: config.maxChars, field: "maxChars", fallback: 8000, min: 0 }),
    stream: boolValue({ value: config.stream, field: "stream", fallback: false }),
    emptyReply: stringValue({ value: config.emptyReply, field: "emptyReply", fallback: "" }),
    errorReply: stringValue({ value: config.errorReply, field: "errorReply", fallback: DEFAULT_ERROR_REPLY }),
    allowSelfReset: boolValue({ value: config.allowSelfReset, field: "allowSelfReset", fallback: true }),
    groupDefaultEnabled: boolValue({
      value: config.groupDefaultEnabled,
      field: "groupDefaultEnabled",
      fallback: true,
    }),
    namespace: stringValue({ value: config.namespace, field: "namespace", fallback: "agent-command" }) || "agent-command",
    trigger: resolveTrigger(config.trigger),
    access: resolveAccess(config.access),
    output: resolveOutput(config.output),
    sourceContext: resolveSourceContext(config.sourceContext),
    attachments: resolveAttachments(config.attachments),
  };
}
function resolveHooks(config: AgentCommandConfig): Pick<
  ResolvedConfig,
  "logger" | "secrets" | "scopePolicy" | "now" | "sleep" | "uuid"
> {
  return {
    ...(config.logger === undefined ? {} : { logger: config.logger }),
    secrets: stringArray({ value: config.secrets, field: "secrets", fallback: [] }),
    scopePolicy: objectValue({ value: config.scopePolicy, field: "scopePolicy" }) as ScopePolicy,
    now: config.now ?? Date.now,
    sleep: config.sleep ?? defaultSleep,
    uuid: config.uuid ?? createUuid(),
  };
}
function isConfigObject(config: unknown): config is AgentCommandConfig {
  if (typeof config !== "object") return false;
  if (config === null) return false;
  return !Array.isArray(config);
}
export function resolveConfig(config: AgentCommandConfig = {}): ResolvedConfig {
  if (!isConfigObject(config)) fail("config must be an object");
  return {
    ...resolveServices(config),
    ...resolveBehavior(config),
    ...resolveHooks(config),
  };
}
