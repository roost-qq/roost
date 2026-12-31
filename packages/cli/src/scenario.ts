#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * `roost test:scenario` — reads scenario files and runs them through @roost/test-kit.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { agentCommandModule, resolveConfig, type AgentCommandConfig } from "@roost/agent-command";
import type { Context } from "@roost/kernel";
import {
  createMemorySessionService,
  createScriptedAiChat,
  parseScenarioYaml,
  runScenario,
  type ScenarioDiffEntry,
  type ScenarioDocument,
  type ScenarioModuleFactory,
  type ScriptedAiScript,
} from "@roost/test-kit";
import { createEchoModule } from "./echo.js";

export interface ScenarioCliOptions {
  dir?: string;
  filter?: string;
  json?: boolean;
  cwd?: string;
}

const AI_SERVICE = "ai.chat@1";
const SESSION_SERVICE = "session@1";

const ROOT_CONFIG_KEYS = new Set(["llm", "session", "agent"]);
const LLM_CONFIG_KEYS = new Set(["script", "exhausted", "chunkSize"]);
const SESSION_CONFIG_KEYS = new Set(["maxMessages", "maxChars"]);
const FORBIDDEN_AGENT_HOOKS = new Set(["logger", "secrets", "now", "sleep", "uuid"]);
const AGENT_CONFIG_KEYS = new Set([
  "aiService", "sessionService", "adapterService", "capabilitiesService",
  "systemPrompt", "maxMessages", "maxChars", "model", "stream", "emptyReply",
  "errorReply", "allowSelfReset", "groupDefaultEnabled", "namespace", "scopePolicy",
  "trigger", "access", "output",
]);
const NESTED_AGENT_KEYS: Record<string, Set<string>> = {
  trigger: new Set(["prefixes", "mention", "keywords", "privateDirect", "groupPassthrough", "mentionPlatforms"]),
  access: new Set(["owners", "admins", "whitelist", "blacklist"]),
  output: new Set(["format", "maxTextLen", "quote", "minIntervalMs", "maxReplyChars"]),
  scopePolicy: new Set(["container", "dmScope", "threadInherit", "group", "memoryScope"]),
};
const LIST_KEYS = new Set(["whitelist", "blacklist"]);

interface ParsedAgentScenarioConfig {
  script: ScriptedAiScript;
  exhausted?: "throw" | "empty";
  chunkSize?: number;
  sessionWindow: { maxMessages?: number; maxChars?: number };
  agent: AgentCommandConfig;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  if (Array.isArray(value)) return false;
  return hasPlainPrototype(value);
}

function hasPlainPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertRecord(input: { value: unknown; label: string }): Record<string, unknown> {
  if (!isPlainRecord(input.value)) throw new Error(`agent-command scenario: ${input.label} must be a mapping`);
  return input.value;
}

function ensureAllowedKey(input: { key: string; allowed: Set<string>; label: string }): void {
  if (!input.allowed.has(input.key)) throw new Error(`agent-command scenario: unsupported ${input.label}.${input.key} field`);
}

function assertAllowedKeys(input: { value: Record<string, unknown>; allowed: Set<string>; label: string }): void {
  for (const key of Object.keys(input.value)) ensureAllowedKey({ key, allowed: input.allowed, label: input.label });
}

function optionalBoundedInt(input: { value: unknown; min: number; label: string }): number | undefined {
  if (input.value === undefined) return undefined;
  if (!isIntAtLeast(input.value, input.min)) {
    throw new Error(`agent-command scenario: ${input.label} must be an integer >= ${input.min}`);
  }
  return input.value;
}

function isIntAtLeast(value: unknown, min: number): value is number {
  if (typeof value !== "number") return false;
  if (!Number.isInteger(value)) return false;
  return value >= min;
}

function optionalNonNegativeInt(input: { value: unknown; label: string }): number | undefined {
  return optionalBoundedInt({ ...input, min: 0 });
}

function optionalPositiveInt(input: { value: unknown; label: string }): number | undefined {
  return optionalBoundedInt({ ...input, min: 1 });
}

function isExhaustedMode(value: unknown): value is "throw" | "empty" {
  if (value === "throw") return true;
  return value === "empty";
}

function parseLlmConfig(value: unknown): Pick<ParsedAgentScenarioConfig, "script" | "exhausted" | "chunkSize"> {
  if (value === undefined) return { script: [] };
  const record = assertRecord({ value, label: "llm" });
  assertAllowedKeys({ value: record, allowed: LLM_CONFIG_KEYS, label: "llm" });
  const exhausted: unknown = record.exhausted === undefined ? "throw" : record.exhausted;
  if (!isExhaustedMode(exhausted)) throw new Error('agent-command scenario: llm.exhausted must be "throw" or "empty"');
  const script = (record.script === undefined ? [] : record.script) as ScriptedAiScript;
  const chunkSize = optionalPositiveInt({ value: record.chunkSize, label: "llm.chunkSize" });
  return { script, exhausted, ...(chunkSize === undefined ? {} : { chunkSize }) };
}

function parseSessionConfig(value: unknown): ParsedAgentScenarioConfig["sessionWindow"] {
  if (value === undefined) return {};
  const record = assertRecord({ value, label: "session" });
  assertAllowedKeys({ value: record, allowed: SESSION_CONFIG_KEYS, label: "session" });
  const maxMessages = optionalNonNegativeInt({ value: record.maxMessages, label: "session.maxMessages" });
  const maxChars = optionalNonNegativeInt({ value: record.maxChars, label: "session.maxChars" });
  return {
    ...(maxMessages === undefined ? {} : { maxMessages }),
    ...(maxChars === undefined ? {} : { maxChars }),
  };
}

const USER_GROUP_KEYS = new Set(["users", "groups"]);

function checkListSubKey(input: { value: Record<string, unknown>; key: string; label: string }): void {
  const sub = input.value[input.key];
  if (!isPlainRecord(sub)) return;
  assertAllowedKeys({ value: sub, allowed: USER_GROUP_KEYS, label: `${input.label}.${input.key}` });
}

function assertListSubKeys(input: { value: Record<string, unknown>; label: string }): void {
  for (const key of LIST_KEYS) checkListSubKey({ value: input.value, key, label: input.label });
}

function ensureNotHookField(input: { record: Record<string, unknown>; key: string }): void {
  if (!Object.hasOwn(input.record, input.key)) return;
  throw new Error(`agent-command scenario: agent.${input.key} is managed by the scenario factory and cannot be set in config`);
}

function assertNoHookFields(record: Record<string, unknown>): void {
  for (const key of FORBIDDEN_AGENT_HOOKS) ensureNotHookField({ record, key });
}

function checkAgentSection(input: { record: Record<string, unknown>; section: string; allowed: Set<string> }): void {
  const sub = input.record[input.section];
  if (!isPlainRecord(sub)) return;
  assertAllowedKeys({ value: sub, allowed: input.allowed, label: `agent.${input.section}` });
  if (input.section === "access") assertListSubKeys({ value: sub, label: "agent.access" });
}

function assertAgentSections(record: Record<string, unknown>): void {
  for (const [section, allowed] of Object.entries(NESTED_AGENT_KEYS)) checkAgentSection({ record, section, allowed });
}

function copyDefinedField(input: { target: Record<string, unknown>; source: Record<string, unknown>; key: string }): void {
  if (input.source[input.key] === undefined) return;
  input.target[input.key] = input.source[input.key];
}

function pickDefinedFields(source: Record<string, unknown>, keys: Set<string>): Record<string, unknown> {
  const target: Record<string, unknown> = {};
  for (const key of keys) copyDefinedField({ target, source, key });
  return target;
}

function pickAgentConfig(value: unknown): AgentCommandConfig {
  if (value === undefined) return {};
  const record = assertRecord({ value, label: "agent" });
  assertNoHookFields(record);
  assertAllowedKeys({ value: record, allowed: AGENT_CONFIG_KEYS, label: "agent" });
  assertAgentSections(record);
  const picked = pickDefinedFields(record, AGENT_CONFIG_KEYS);
  resolveConfig(picked as AgentCommandConfig);
  return picked as AgentCommandConfig;
}

function parseAgentScenarioConfig(config: unknown): ParsedAgentScenarioConfig {
  if (config === undefined) return { script: [], sessionWindow: {}, agent: {} };
  const record = assertRecord({ value: config, label: "module config" });
  for (const key of Object.keys(record)) {
    if (!ROOT_CONFIG_KEYS.has(key)) throw new Error(`agent-command scenario: unsupported config.${key} field`);
  }
  return {
    ...parseLlmConfig(record.llm),
    sessionWindow: parseSessionConfig(record.session),
    agent: pickAgentConfig(record.agent),
  };
}

/**
 * Scenario module factory for `agent-command` (alias `agent`): provides scripted
 * `ai.chat@1` + in-memory `session@1`, then loads the real `agentCommandModule` as a
 * child plugin. Never grants owners implicitly, never reads env/credentials and
 * never registers network adapters (runner's adapter-sandbox owns messaging).
 */
export const createAgentCommandScenarioModule: ScenarioModuleFactory = (input) => {
  const parsed = parseAgentScenarioConfig(input.config);
  const now = input.now ?? (() => 0);
  const ai = createScriptedAiChat(parsed.script, {
    now,
    ...(parsed.exhausted === undefined ? {} : { exhausted: parsed.exhausted }),
    ...(parsed.chunkSize === undefined ? {} : { chunkSize: parsed.chunkSize }),
  });
  let uuidSeq = 0;
  const agentConfig: AgentCommandConfig = {
    ...parsed.agent,
    now,
    sleep: async () => {},
    secrets: [],
    uuid: () => `sc-agent-${++uuidSeq}`,
  };
  return {
    name: "agent-command",
    apply(ctx: Context): void {
      const session = createMemorySessionService({ window: parsed.sessionWindow, now });
      ctx.provide(AI_SERVICE, ai);
      ctx.provide(SESSION_SERVICE, session);
      ctx.effect(() => () => session.close());
      ctx.plugin(agentCommandModule, agentConfig);
    },
  };
};

export const SCENARIO_MODULES: Record<string, ScenarioModuleFactory> = {
  echo: createEchoModule,
  "agent-command": createAgentCommandScenarioModule,
  agent: createAgentCommandScenarioModule,
};

interface ScenarioReportEntry {
  id: string;
  ok: boolean;
  diff: ScenarioDiffEntry[];
}

interface CollectedReports {
  reports: ScenarioReportEntry[];
  hasErrors: boolean;
}

function isYamlName(name: string): boolean {
  if (name.endsWith(".yaml")) return true;
  return name.endsWith(".yml");
}

function collectYamlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      files.push(...collectYamlFiles(full));
      continue;
    }
    if (isYamlName(name)) files.push(full);
  }
  return files;
}

function formatValue(value: unknown): string {
  return value === undefined ? "<none>" : JSON.stringify(value);
}

function formatDiff(entry: ScenarioDiffEntry): string {
  if (entry.kind === "missing") return `${entry.path}: missing (expected ${formatValue(entry.expected)})`;
  if (entry.kind === "extra") return `${entry.path}: extra (actual ${formatValue(entry.actual)})`;
  return `${entry.path}: changed (expected ${formatValue(entry.expected)}, actual ${formatValue(entry.actual)})`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function writeError(json: boolean, code: string, message: string): void {
  process.stderr.write(
    json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`,
  );
}

async function runFile(input: {
  file: string;
  display: string;
  filter: string | undefined;
}): Promise<ScenarioReportEntry | undefined> {
  const scenario: ScenarioDocument = parseScenarioYaml(readFileSync(input.file, "utf8"), input.display);
  if (input.filter) {
    if (!String(scenario.id ?? "").includes(input.filter)) return undefined;
  }
  const result = await runScenario(scenario, { modules: SCENARIO_MODULES });
  return { id: result.id, ok: result.ok, diff: result.diff };
}

async function collectReports(input: {
  files: string[];
  cwd: string;
  filter: string | undefined;
  json: boolean;
}): Promise<CollectedReports> {
  const reports: ScenarioReportEntry[] = [];
  let hasErrors = false;
  for (const file of input.files) {
    const display = relative(input.cwd, file).replace(/\\/g, "/");
    try {
      const report = await runFile({ file, display, filter: input.filter });
      if (report) reports.push(report);
    } catch (error) {
      hasErrors = true;
      writeError(input.json, "ROOST-E-CLI-004", errorMessage(error));
    }
  }
  return { reports, hasErrors };
}

function allPassed(input: { hasErrors: boolean; passed: number; total: number }): boolean {
  if (input.hasErrors) return false;
  return input.passed === input.total;
}

function writeJsonOutput(input: { ok: boolean; reports: ScenarioReportEntry[]; passed: number }): void {
  process.stdout.write(
    `${JSON.stringify(
      { ok: input.ok, total: input.reports.length, passed: input.passed, scenarios: input.reports },
      null,
      2,
    )}\n`,
  );
}

function writeTextOutput(input: { reports: ScenarioReportEntry[]; passed: number }): void {
  for (const report of input.reports) {
    process.stdout.write(`${report.ok ? "PASS" : "FAIL"} ${report.id}\n`);
    for (const entry of report.diff) process.stdout.write(`  ${formatDiff(entry)}\n`);
  }
  process.stdout.write(`${input.passed}/${input.reports.length} scenarios passed\n`);
}

export async function runScenarioCli(options: ScenarioCliOptions = {}): Promise<number> {
  const json = options.json === true;
  const cwd = options.cwd ?? process.cwd();
  const dir = resolve(cwd, options.dir ?? "scenarios");
  let files: string[];
  try {
    files = collectYamlFiles(dir);
  } catch (error) {
    writeError(json, "ROOST-E-CLI-003", `cannot read scenario directory ${dir}: ${errorMessage(error)}`);
    return 2;
  }
  const collected = await collectReports({ files, cwd, filter: options.filter, json });
  const passed = collected.reports.filter((report) => report.ok).length;
  const ok = allPassed({ hasErrors: collected.hasErrors, passed, total: collected.reports.length });
  if (json) writeJsonOutput({ ok, reports: collected.reports, passed });
  else writeTextOutput({ reports: collected.reports, passed });
  return ok ? 0 : 1;
}

function parseCliArgs(argv: string[]): ScenarioCliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: "string" },
      filter: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  return { dir: values.dir, filter: values.filter, json: values.json === true };
}

async function main(): Promise<void> {
  let options: ScenarioCliOptions;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    process.exitCode = await runScenarioCli(options);
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 2;
  }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) void main();
