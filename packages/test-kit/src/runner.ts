// SPDX-License-Identifier: MPL-2.0
/**
 * Scenario runner and structured reply diff.
 */
import type { ModuleDefinition } from "@roost/kernel";
import type { Message, Segment } from "@roost/sdk";
import { createVirtualClock, type VirtualClock } from "./clock.js";
import { createTestHost, type TestHost } from "./host.js";
import { createSandboxAdapter, type SandboxAdapter } from "./sandbox.js";
import type { ScenarioDocument, ScenarioExpectedReply } from "./scenario.js";

const ADAPTER_SERVICE = "adapter.qq-official@1";
const SUPPORTED_MODULES: ReadonlySet<string> = new Set(["echo", "adapter-sandbox"]);
const SEND_ERROR_CODE = "ROOST-E-SANDBOX-001";

type SendErrorMode = "once" | "always";

export interface ScenarioDiffEntry {
  path: string;
  kind: "missing" | "extra" | "changed";
  expected: unknown;
  actual: unknown;
}

export interface ScenarioResult {
  id: string;
  module?: string;
  title?: string;
  ok: boolean;
  diff: ScenarioDiffEntry[];
  actual: Message[];
}

export interface RunScenarioOptions {
  appId?: string;
  platform?: string;
  startMs?: number;
}

interface RecordInput {
  value: unknown;
  label: string;
}

interface ScenarioParts {
  id: string;
  module?: string;
  title?: string;
  given: Record<string, unknown>;
  when: unknown[];
  expect: Record<string, unknown>;
}

interface ScenarioSetup {
  parts: ScenarioParts;
  appId: string;
  platform: string;
  moduleNames: string[];
  sendError: SendErrorMode | undefined;
}

interface SendBot {
  send(message: Message): Promise<{ id: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  return !Array.isArray(value);
}

function asRecord(input: RecordInput): Record<string, unknown> {
  if (!isRecord(input.value)) throw new Error(`${input.label} must be an object`);
  return input.value;
}

function asArray(input: RecordInput): unknown[] {
  if (!Array.isArray(input.value)) throw new Error(`${input.label} must be a list`);
  return input.value;
}

function requireString(input: { value: unknown; field: string; id: string }): string {
  if (typeof input.value !== "string") {
    throw new Error(`scenario ${input.id}: when entry requires string "${input.field}"`);
  }
  if (input.value.length === 0) {
    throw new Error(`scenario ${input.id}: when entry requires string "${input.field}"`);
  }
  return input.value;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return undefined;
}

function optionalNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  return undefined;
}

function pickString(input: { primary: unknown; fallback: unknown; defaultValue: string }): string {
  const fromPrimary = optionalString(input.primary);
  if (fromPrimary !== undefined) return fromPrimary;
  const fromFallback = optionalString(input.fallback);
  if (fromFallback !== undefined) return fromFallback;
  return input.defaultValue;
}

function pickModuleName(record: Record<string, unknown>): string {
  const fromModule = optionalString(record.module);
  if (fromModule !== undefined) return fromModule;
  const fromName = optionalString(record.name);
  if (fromName !== undefined) return fromName;
  return "";
}

function moduleEntryName(input: { entry: unknown; id: string }): string {
  const direct = optionalString(input.entry);
  if (direct !== undefined) return direct;
  const record = asRecord({ value: input.entry, label: `scenario ${input.id}: given.modules entry` });
  return pickModuleName(record);
}

function parseModuleNames(input: { value: unknown; id: string }): string[] {
  if (input.value === undefined) return [];
  const entries = asArray({ value: input.value, label: `scenario ${input.id}: given.modules` });
  const names: string[] = [];
  for (const entry of entries) {
    const name = moduleEntryName({ entry, id: input.id });
    if (name.length === 0) throw new Error(`scenario ${input.id}: module entry requires a module name`);
    names.push(name);
  }
  return names;
}

function parseSendError(value: unknown, id: string): SendErrorMode | undefined {
  if (value === undefined) return undefined;
  if (value === "once" || value === "always") return value;
  throw new Error(`scenario ${id}: given.sendError must be "once" or "always"`);
}

function createSendError(mode: SendErrorMode | undefined): Error | (() => Error | undefined) | undefined {
  if (mode === undefined) return undefined;
  if (mode === "always") return new Error(`${SEND_ERROR_CODE}: scenario send failure (always)`);
  let failed = false;
  return () => {
    if (failed) return undefined;
    failed = true;
    return new Error(`${SEND_ERROR_CODE}: scenario send failure (once)`);
  };
}

function textOf(segment: Segment): string {
  const text = (segment as { text?: unknown }).text;
  if (typeof text === "string") return text;
  return "";
}

function segmentText(segment: Segment): string {
  if (segment.type === "text") return textOf(segment);
  if (segment.type === "markdown") return textOf(segment);
  return "";
}

function collectEchoText(message: Message): string {
  let text = "";
  for (const segment of message.segments) text += segmentText(segment);
  return text;
}

function buildEchoReply(input: { message: Message; appId: string; now: () => number }): Message {
  const message = input.message;
  return {
    id: globalThis.crypto.randomUUID(),
    platform: message.platform,
    botId: input.appId,
    channel: { ...message.channel },
    sender: { id: "bot", role: "owner" },
    segments: [{ type: "text", text: collectEchoText(message) }],
    timestamp: input.now(),
  };
}

function createEchoModule(input: { appId: string; now: () => number }): ModuleDefinition {
  return {
    name: "echo",
    apply(ctx) {
      ctx.on("message.received", (raw) => {
        const message = raw as Message;
        const bot = ctx.get<SendBot>(ADAPTER_SERVICE);
        if (!bot) return;
        const reply = buildEchoReply({ message, appId: input.appId, now: input.now });
        void Promise.resolve(bot.send(reply)).catch(() => {});
      });
    },
  };
}

interface InboundBaseInput {
  adapter: SandboxAdapter;
  event: Record<string, unknown>;
  id: string;
}

function inboundMessageFields(input: InboundBaseInput): { id: string; content: string; sender: string; timestamp: number | undefined } {
  return {
    id: requireString({ value: input.event.id, field: "id", id: input.id }),
    content: optionalString(input.event.content) ?? "",
    sender: requireString({ value: input.event.sender, field: "sender", id: input.id }),
    timestamp: optionalNumber(input.event.timestamp),
  };
}

function buildC2CInbound(input: InboundBaseInput): Message {
  const fields = inboundMessageFields(input);
  const channel = optionalString(input.event.channel);
  return input.adapter.inbound.c2c({ ...fields, channel });
}

function buildGroupInbound(input: InboundBaseInput): Message {
  const fields = inboundMessageFields(input);
  const groupId = requireString({ value: input.event.groupId, field: "groupId", id: input.id });
  return input.adapter.inbound.groupAt({ ...fields, groupId });
}

function buildInbound(input: InboundBaseInput & { type: string }): Message {
  if (input.type === "c2c") return buildC2CInbound(input);
  if (input.type === "groupAt") return buildGroupInbound(input);
  throw new Error(`scenario ${input.id}: unknown message type "${input.type}"`);
}

async function flush(host: TestHost): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await host.advance(0);
    await Promise.resolve();
  }
}

function normalizeReplyField(key: string, value: unknown): unknown {
  if (key === "channel") {
    return typeof value === "string" ? { id: value } : value;
  }
  if (key === "sender") {
    return typeof value === "string" ? { id: value } : value;
  }
  return value;
}

function normalizeExpectedReply(reply: ScenarioExpectedReply): Record<string, unknown> {
  const source = reply as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    normalized[key] = normalizeReplyField(key, value);
  }
  return normalized;
}

function diffValue(input: {
  path: string;
  expected: unknown;
  actual: unknown;
  diff: ScenarioDiffEntry[];
}): void {
  if (Array.isArray(input.expected)) {
    diffArray({ path: input.path, expected: input.expected, actual: input.actual, diff: input.diff });
    return;
  }
  if (isRecord(input.expected)) {
    diffRecord({ path: input.path, expected: input.expected, actual: input.actual, diff: input.diff });
    return;
  }
  if (input.expected !== input.actual) {
    input.diff.push({
      path: input.path,
      kind: "changed",
      expected: input.expected,
      actual: input.actual,
    });
  }
}

function diffArray(input: {
  path: string;
  expected: unknown[];
  actual: unknown;
  diff: ScenarioDiffEntry[];
}): void {
  if (!Array.isArray(input.actual)) {
    input.diff.push({ path: input.path, kind: "changed", expected: input.expected, actual: input.actual });
    return;
  }
  const actualList = input.actual;
  const max = Math.max(input.expected.length, actualList.length);
  for (let index = 0; index < max; index += 1) {
    diffArrayItem({
      path: input.path,
      index,
      expected: input.expected,
      actual: actualList,
      diff: input.diff,
    });
  }
}

function diffArrayItem(input: {
  path: string;
  index: number;
  expected: unknown[];
  actual: unknown[];
  diff: ScenarioDiffEntry[];
}): void {
  const itemPath = `${input.path}[${input.index}]`;
  if (input.index >= input.actual.length) {
    input.diff.push({
      path: itemPath,
      kind: "missing",
      expected: input.expected[input.index],
      actual: undefined,
    });
    return;
  }
  if (input.index >= input.expected.length) {
    input.diff.push({
      path: itemPath,
      kind: "extra",
      expected: undefined,
      actual: input.actual[input.index],
    });
    return;
  }
  diffValue({
    path: itemPath,
    expected: input.expected[input.index],
    actual: input.actual[input.index],
    diff: input.diff,
  });
}

function diffRecord(input: {
  path: string;
  expected: Record<string, unknown>;
  actual: unknown;
  diff: ScenarioDiffEntry[];
}): void {
  if (!isRecord(input.actual)) {
    input.diff.push({ path: input.path, kind: "changed", expected: input.expected, actual: input.actual });
    return;
  }
  for (const [key, expectedValue] of Object.entries(input.expected)) {
    if (expectedValue === undefined) continue;
    diffRecordField({
      path: input.path,
      key,
      expected: expectedValue,
      actual: input.actual,
      diff: input.diff,
    });
  }
}

function diffRecordField(input: {
  path: string;
  key: string;
  expected: unknown;
  actual: Record<string, unknown>;
  diff: ScenarioDiffEntry[];
}): void {
  const childPath = `${input.path}.${input.key}`;
  const actualValue = input.actual[input.key];
  if (actualValue === undefined) {
    input.diff.push({ path: childPath, kind: "missing", expected: input.expected, actual: undefined });
    return;
  }
  diffValue({ path: childPath, expected: input.expected, actual: actualValue, diff: input.diff });
}

function diffReplyAt(input: {
  index: number;
  expected: ScenarioExpectedReply[];
  actual: Message[];
  diff: ScenarioDiffEntry[];
}): void {
  const path = `replies[${input.index}]`;
  if (input.index >= input.actual.length) {
    input.diff.push({ path, kind: "missing", expected: input.expected[input.index], actual: undefined });
    return;
  }
  if (input.index >= input.expected.length) {
    input.diff.push({ path, kind: "extra", expected: undefined, actual: input.actual[input.index] });
    return;
  }
  const expectedReply = input.expected[input.index];
  if (expectedReply === undefined) return;
  diffValue({
    path,
    expected: normalizeExpectedReply(expectedReply),
    actual: input.actual[input.index],
    diff: input.diff,
  });
}

export function diffReplies(expected: ScenarioExpectedReply[], actual: Message[]): ScenarioDiffEntry[] {
  const diff: ScenarioDiffEntry[] = [];
  const expectedList = Array.isArray(expected) ? expected : [];
  const actualList = Array.isArray(actual) ? actual : [];
  const max = Math.max(expectedList.length, actualList.length);
  for (let index = 0; index < max; index += 1) {
    diffReplyAt({ index, expected: expectedList, actual: actualList, diff });
  }
  return diff;
}

function readScenarioId(raw: Record<string, unknown>): string {
  const id = optionalString(raw.id);
  if (id === undefined) return "";
  if (id.length === 0) return "";
  return id;
}

function splitScenario(scenario: ScenarioDocument): ScenarioParts {
  const raw = asRecord({ value: scenario, label: "scenario" });
  const id = readScenarioId(raw);
  if (id.length === 0) throw new Error("scenario: id is required");
  const given = raw.given === undefined ? {} : asRecord({ value: raw.given, label: `scenario ${id}: given` });
  const when = raw.when === undefined ? [] : asArray({ value: raw.when, label: `scenario ${id}: when` });
  const expect = raw.expect === undefined ? {} : asRecord({ value: raw.expect, label: `scenario ${id}: expect` });
  const parts: ScenarioParts = { id, given, when, expect };
  const moduleName = optionalString(raw.module);
  if (moduleName !== undefined) parts.module = moduleName;
  const title = optionalString(raw.title);
  if (title !== undefined) parts.title = title;
  return parts;
}

function prepareScenario(input: { scenario: ScenarioDocument; options: RunScenarioOptions }): ScenarioSetup {
  const parts = splitScenario(input.scenario);
  const appId = pickString({
    primary: parts.given.appId,
    fallback: input.options.appId,
    defaultValue: "test-app",
  });
  const platform = pickString({
    primary: parts.given.platform,
    fallback: input.options.platform,
    defaultValue: "qq-official",
  });
  const moduleNames = parseModuleNames({ value: parts.given.modules, id: parts.id });
  for (const name of moduleNames) {
    if (!SUPPORTED_MODULES.has(name)) throw new Error(`scenario ${parts.id}: unknown module "${name}"`);
  }
  const sendError = parseSendError(parts.given.sendError, parts.id);
  return { parts, appId, platform, moduleNames, sendError };
}

function createScenarioRuntime(input: {
  clock: VirtualClock;
  appId: string;
  platform: string;
  moduleNames: string[];
  sendError: SendErrorMode | undefined;
}): { host: TestHost; adapter: SandboxAdapter } {
  const now = () => input.clock.now();
  const adapter = createSandboxAdapter({
    appId: input.appId,
    platform: input.platform,
    sendError: createSendError(input.sendError),
    now,
  });
  const host = createTestHost({ clock: input.clock });
  host.load(adapter.module);
  for (const name of input.moduleNames) {
    if (name === "echo") host.load(createEchoModule({ appId: input.appId, now }));
  }
  return { host, adapter };
}

function readEventName(event: Record<string, unknown>): string {
  const name = optionalString(event.event);
  if (name === undefined) return "";
  return name;
}

async function executeWhenEvents(input: {
  host: TestHost;
  adapter: SandboxAdapter;
  when: unknown[];
  id: string;
}): Promise<void> {
  for (const rawEvent of input.when) {
    const event = asRecord({ value: rawEvent, label: `scenario ${input.id}: when entry` });
    const eventName = readEventName(event);
    if (eventName !== "message") throw new Error(`scenario ${input.id}: unknown event "${eventName}"`);
    const type = optionalString(event.type) ?? "";
    const message = buildInbound({ adapter: input.adapter, event, type, id: input.id });
    input.host.emitMessage(message);
    await flush(input.host);
  }
}

function extraReplies(sent: Message[]): ScenarioDiffEntry[] {
  return sent.map((message, index) => ({
    path: `replies[${index}]`,
    kind: "extra" as const,
    expected: undefined,
    actual: message,
  }));
}

function readExpectedReplies(input: { value: unknown; id: string }): ScenarioExpectedReply[] {
  if (input.value === undefined) return [];
  const replies = asArray({ value: input.value, label: `scenario ${input.id}: expect.replies` });
  return replies as ScenarioExpectedReply[];
}

function compareSent(input: {
  expect: Record<string, unknown>;
  sent: Message[];
  id: string;
}): ScenarioDiffEntry[] {
  if (input.expect.silent === true) return extraReplies(input.sent);
  return diffReplies(readExpectedReplies({ value: input.expect.replies, id: input.id }), input.sent);
}

function buildResult(input: {
  parts: ScenarioParts;
  diff: ScenarioDiffEntry[];
  actual: Message[];
}): ScenarioResult {
  const result: ScenarioResult = {
    id: input.parts.id,
    ok: input.diff.length === 0,
    diff: input.diff,
    actual: input.actual,
  };
  if (input.parts.module !== undefined) result.module = input.parts.module;
  if (input.parts.title !== undefined) result.title = input.parts.title;
  return result;
}

export async function runScenario(
  scenario: ScenarioDocument,
  options: RunScenarioOptions = {},
): Promise<ScenarioResult> {
  const setup = prepareScenario({ scenario, options });
  const clock = createVirtualClock(options.startMs ?? 0);
  const runtime = createScenarioRuntime({
    clock,
    appId: setup.appId,
    platform: setup.platform,
    moduleNames: setup.moduleNames,
    sendError: setup.sendError,
  });
  try {
    await executeWhenEvents({
      host: runtime.host,
      adapter: runtime.adapter,
      when: setup.parts.when,
      id: setup.parts.id,
    });
    const sent = [...runtime.host.sent];
    const diff = compareSent({ expect: setup.parts.expect, sent, id: setup.parts.id });
    return buildResult({ parts: setup.parts, diff, actual: sent });
  } finally {
    await runtime.host.dispose();
  }
}
