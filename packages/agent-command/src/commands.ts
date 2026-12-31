// SPDX-License-Identifier: MPL-2.0
/**
 * Administrative and self-service commands. Command messages never enter the
 * conversation history and never call the model.
 */
import type { Message, SessionService } from "@roost/sdk";
import type { ResolvedConfig } from "./config.js";
import type { GroupSwitchStore } from "./access.js";
import type { AgentCommandMetrics, MetricsSnapshot } from "./metrics.js";
import { redactSecrets } from "@roost/agent-core";
export type CommandName = "reset" | "new" | "status" | "on" | "off" | "help";
const COMMAND_NAMES: readonly CommandName[] = ["reset", "new", "status", "on", "off", "help"];
const DENY_REPLIES: Record<CommandName, string> = {
  reset: "无权限：仅所有者或管理员可重置当前会话。",
  new: "无权限：仅所有者或管理员可重置当前会话。",
  status: "无权限：仅所有者或管理员可查看状态。",
  on: "无权限：仅所有者或管理员可切换群开关。",
  off: "无权限：仅所有者或管理员可切换群开关。",
  help: "无权限。",
};
export interface ParsedCommand {
  name: CommandName;
  args: string;
}
export interface CommandContext {
  message: Message;
  scopeId: string;
  privileged: boolean;
  isPrivate: boolean;
  config: ResolvedConfig;
  session: SessionService | undefined;
  switchStore: GroupSwitchStore;
  metrics: AgentCommandMetrics;
  logError?: (operation: string, error: unknown) => void;
}
export interface CommandResult {
  reply: string;
}
export function parseCommand(text: string): ParsedCommand | undefined {
  const trimmed = typeof text === "string" ? text.trim() : "";
  const match = /^\/([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return undefined;
  const name = match[1]!.toLowerCase();
  if (!(COMMAND_NAMES as readonly string[]).includes(name)) return undefined;
  return { name: name as CommandName, args: (match[2] ?? "").trim() };
}
export function describeTrigger(config: ResolvedConfig): string {
  const trigger = config.trigger;
  const prefixes = trigger.prefixes.length > 0 ? trigger.prefixes.join(" ") : "（无）";
  const keywords = trigger.keywords.length > 0 ? trigger.keywords.join("、") : "（无）";
  return [
    `前缀=${prefixes}`,
    `@机器人=${trigger.mention ? "开" : "关"}`,
    `关键词=${keywords}`,
    `私聊直通=${trigger.privateDirect ? "开" : "关"}`,
    `群透传=${trigger.groupPassthrough}`,
  ].join(" ");
}
export function buildHelpText(config: ResolvedConfig): string {
  return [
    "可用指令：",
    "/reset（/new）— 重置当前会话历史（私聊可由本人执行，群聊仅所有者/管理员）",
    "/status — 查看当前会话状态（所有者/管理员）",
    "/on — 开启当前群对话（所有者/管理员）",
    "/off — 关闭当前群对话（所有者/管理员）",
    "/help — 显示本帮助",
    `触发方式：${describeTrigger(config)}`,
  ].join("\n");
}
function denyReply(name: CommandName): string {
  return DENY_REPLIES[name];
}
function resetAllowed(ctx: CommandContext): boolean {
  if (ctx.privileged) return true;
  return ctx.isPrivate && ctx.config.allowSelfReset;
}
async function resetReply(ctx: CommandContext): Promise<string> {
  if (!ctx.session) return "重置失败：会话服务不可用。";
  try {
    await ctx.session.reset(ctx.scopeId);
    return "已重置当前会话历史。";
  } catch (error) {
    ctx.logError?.("command-reset", error);
    return "重置当前会话失败，请稍后再试。";
  }
}
async function historyCount(ctx: CommandContext): Promise<string> {
  if (!ctx.session) return "未知";
  try {
    const stats = await ctx.session.stats(ctx.scopeId);
    return String(stats.count);
  } catch (error) {
    ctx.logError?.("command-status", error);
    return "未知";
  }
}
async function switchState(ctx: CommandContext): Promise<string> {
  if (ctx.isPrivate) return "不适用（私聊）";
  const target = {
    platform: ctx.message.platform,
    botAccount: ctx.message.botId,
    channelId: ctx.message.channel.id,
  };
  try {
    const enabled = await ctx.switchStore.isEnabled(target);
    return enabled ? "开启" : "关闭";
  } catch (error) {
    ctx.logError?.("command-status", error);
    return "未知";
  }
}
function formatStatus(ctx: CommandContext, count: string, switchText: string, snapshot: MetricsSnapshot): string {
  const lines = [
    `作用域: ${ctx.scopeId}`,
    `触发模式: ${describeTrigger(ctx.config)}`,
    `模型: ${ctx.config.model ?? "(provider 默认)"}`,
    `上下文: 历史 ${count} 条，maxMessages=${ctx.config.maxMessages}，maxChars=${ctx.config.maxChars}`,
    `群开关: ${switchText}`,
    `指标: received=${snapshot.received} triggered=${snapshot.triggered} ignored=${snapshot.ignored} modelCalls=${snapshot.modelCalls} modelErrors=${snapshot.modelErrors} replies=${snapshot.replies} chunks=${snapshot.chunks} sent=${snapshot.sent} dropped=${snapshot.dropped} rateLimited=${snapshot.rateLimited} commandHandled=${snapshot.commandHandled} replyFailed=${snapshot.replyFailed}`,
  ];
  return redactSecrets(lines.join("\n"), ctx.config.secrets);
}
async function statusReply(ctx: CommandContext): Promise<string> {
  const count = await historyCount(ctx);
  const switchText = await switchState(ctx);
  return formatStatus(ctx, count, switchText, ctx.metrics.snapshot());
}
async function switchReply(name: "on" | "off", ctx: CommandContext): Promise<string> {
  if (ctx.isPrivate) return "私聊会话无需切换群开关。";
  const enabled = name === "on";
  const target = {
    platform: ctx.message.platform,
    botAccount: ctx.message.botId,
    channelId: ctx.message.channel.id,
  };
  try {
    await ctx.switchStore.setEnabled(target, enabled);
  } catch (error) {
    ctx.logError?.("command-switch", error);
    return enabled ? "开启群对话失败，未生效，请稍后再试。" : "关闭群对话失败，未生效，请稍后再试。";
  }
  return enabled ? "本群对话已开启。" : "本群对话已关闭。";
}
type CommandHandler = (ctx: CommandContext) => Promise<string>;
async function resetHandler(ctx: CommandContext): Promise<string> {
  if (!resetAllowed(ctx)) return denyReply("reset");
  return resetReply(ctx);
}
async function statusHandler(ctx: CommandContext): Promise<string> {
  if (!ctx.privileged) return denyReply("status");
  return statusReply(ctx);
}
async function switchHandler(name: "on" | "off", ctx: CommandContext): Promise<string> {
  if (!ctx.privileged) return denyReply(name);
  return switchReply(name, ctx);
}
const HANDLERS: Record<CommandName, CommandHandler> = {
  help: async (ctx) => buildHelpText(ctx.config),
  reset: resetHandler,
  new: resetHandler,
  status: statusHandler,
  on: (ctx) => switchHandler("on", ctx),
  off: (ctx) => switchHandler("off", ctx),
};
export async function executeCommand(name: CommandName, ctx: CommandContext): Promise<CommandResult> {
  const handler = HANDLERS[name];
  if (!handler) return { reply: denyReply(name) };
  return { reply: await handler(ctx) };
}
