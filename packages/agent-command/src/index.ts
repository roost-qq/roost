// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/agent-command — AstrBot-style command and conversation agent module.
 */
export { agentCommandModule, SERVICE_NAME, METRICS_SERVICE, AGENT_SERVICE, MESSAGE_DELIVERED_EVENT } from "./plugin.js";
export type { AgentCommandService } from "./plugin.js";
export { resolveConfig, DEFAULT_SYSTEM_PROMPT, DEFAULT_ERROR_REPLY, DEFAULT_SOURCE_CONTEXT_TEMPLATE } from "./config.js";
export type {
  AgentCommandConfig,
  TriggerConfig,
  AccessConfig,
  OutputConfig,
  SourceContextConfig,
  AttachmentsConfig,
  ResolvedConfig,
  ResolvedTriggerConfig,
  ResolvedAccessConfig,
  ResolvedOutputConfig,
  ResolvedAttachmentsConfig,
  GroupPassthrough,
  OutputFormat,
} from "./config.js";
export { ATTACHMENT_RESOLVED_EVENT, wrapUntrustedFileText, selectAttachments, resolveTurnParts } from "./attachments.js";
export type { SelectedAttachments, ResolvedTurnParts } from "./attachments.js";
export { buildChatMessages, buildSourceContext, sanitizeSourceField, SOURCE_FIELD_MAX } from "./context.js";
export { decideTrigger, extractMessageText, KNOWN_COMMANDS } from "./trigger.js";
export type { TriggerResult, TriggerReason, BotIdentity } from "./trigger.js";
export {
  matchesIdentity,
  isOwner,
  isAdmin,
  isPrivileged,
  checkAccess,
  groupSwitchKey,
  createGroupSwitchStore,
} from "./access.js";
export type { AccessResult, GroupSwitchStore, GroupSwitchStoreOptions } from "./access.js";
export { toChatRef, resolveMessageScope } from "./context.js";
export type { ChatContextOptions } from "./context.js";
export { toPlainText, splitReply, truncateReply, redactSecrets, buildReplyMessage } from "@roost/agent-core";
export type { ReplyMessageInput } from "@roost/agent-core";
export { parseCommand, executeCommand, buildHelpText, describeTrigger } from "./commands.js";
export type { CommandName, CommandContext, CommandResult, ParsedCommand } from "./commands.js";
export { createMetrics, createLogSink, summarizeError } from "./metrics.js";
export type { AgentCommandMetrics, MetricsSnapshot, MetricCounter, LogSink } from "./metrics.js";
