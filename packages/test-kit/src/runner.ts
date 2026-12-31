// SPDX-License-Identifier: MPL-2.0
/**
 * Scenario runner and structured reply diff.
 */
import type { Fiber, ModuleDefinition } from "@roost/kernel";
import type { Message } from "@roost/sdk";
import { createVirtualClock, type VirtualClock } from "./clock.js";
import { createTestHost, type TestHost } from "./host.js";
import { createSandboxAdapter, type SandboxAdapter } from "./sandbox.js";
import type { ScenarioDocument, ScenarioExpectedReply } from "@roost/scenario-core";
import { validateScenarioExpect } from "@roost/scenario-core";

const SEND_ERROR_CODE = "ROOST-E-SANDBOX-001";
const DEFAULT_ACTIVATION_TIMEOUT_MS = 5_000;
const MAX_CONFIG_DEPTH = 32;
const MODULE_ENTRY_KEYS = new Set(["module", "name", "config"]);

export type ScenarioModuleFactory = (input: { appId: string; now: () => number; config?: unknown }) =>
  | ModuleDefinition
  | Promise<ModuleDefinition>;

export interface ScenarioModuleSpec {
  name: string;
  config?: unknown;
}

interface ResolvedScenarioModule { factory: ScenarioModuleFactory; config?: unknown }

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
  modules?: Record<string, ScenarioModuleFactory>;
  /** Bound on waiting for loaded modules (including async apply) to become ACTIVE. */
  activationTimeoutMs?: number;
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
  modules: ResolvedScenarioModule[];
  sendError: SendErrorMode | undefined;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isObjectLike(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isConfigScalar(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "string" || typeof value === "boolean";
}

interface ConfigCheck { label: string; depth: number; seen: Set<object> }

function enterConfig(input: { target: object; check: ConfigCheck }): ConfigCheck {
  if (input.check.depth >= MAX_CONFIG_DEPTH) throw new Error(`${input.check.label}: config nesting is too deep`);
  if (input.check.seen.has(input.target)) throw new Error(`${input.check.label}: config must not be circular`);
  input.check.seen.add(input.target);
  return { ...input.check, depth: input.check.depth + 1 };
}

function checkObjectKey(input: { target: Record<string, unknown>; key: string; check: ConfigCheck }): void {
  if (input.key === "__proto__") throw new Error(`${input.check.label}: config key "__proto__" is forbidden`);
  checkConfigValue({ value: input.target[input.key], check: input.check });
}

function checkConfigObject(input: { target: Record<string, unknown>; check: ConfigCheck }): void {
  const next = enterConfig({ target: input.target, check: input.check });
  try {
    for (const key of Object.getOwnPropertyNames(input.target)) checkObjectKey({ target: input.target, key, check: next });
  } finally {
    input.check.seen.delete(input.target);
  }
}

function checkConfigList(input: { list: unknown[]; check: ConfigCheck }): void {
  if (input.check.depth === 0) throw new Error(`${input.check.label}: config must be a mapping or scalar, not a list`);
  const next = enterConfig({ target: input.list, check: input.check });
  try {
    for (const item of input.list) checkConfigValue({ value: item, check: next });
  } finally {
    input.check.seen.delete(input.list);
  }
}

function checkNonPlainValue(input: { value: unknown; check: ConfigCheck }): void {
  if (isObjectLike(input.value)) throw new Error(`${input.check.label}: config object must have a plain prototype`);
  if (!isConfigScalar(input.value)) throw new Error(`${input.check.label}: config must be a plain object or scalar (string, finite number, boolean, null)`);
}

function checkConfigValue(input: { value: unknown; check: ConfigCheck }): void {
  if (Array.isArray(input.value)) return checkConfigList({ list: input.value, check: input.check });
  if (!isPlainObject(input.value)) return checkNonPlainValue(input);
  checkConfigObject({ target: input.value, check: input.check });
}

function ensureModuleKey(input: { key: string; id: string }): void {
  if (!MODULE_ENTRY_KEYS.has(input.key)) throw new Error(`scenario ${input.id}: given.modules entry has unsupported field "${input.key}"`);
}

function ensureEntryStringField(value: unknown, key: string, id: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`scenario ${id}: given.modules entry "${key}" must be a string`);
  }
}

function assertModuleEntryFields(record: Record<string, unknown>, id: string): void {
  for (const key of Object.keys(record)) ensureModuleKey({ key, id });
  ensureEntryStringField(record.module, "module", id);
  ensureEntryStringField(record.name, "name", id);
}

function entryName(primary: unknown, fallback: unknown): string {
  if (typeof primary === "string") return primary;
  return typeof fallback === "string" ? fallback : "";
}
function ensureModuleName(name: string, id: string): void {
  if (name.trim().length === 0) throw new Error(`scenario ${id}: module entry requires a module name`);
}
function hasDefinedConfig(record: Record<string, unknown>): boolean {
  return Object.hasOwn(record, "config") && record.config !== undefined;
}

function objectModuleSpec(entry: unknown, id: string): ScenarioModuleSpec {
  if (!isPlainObject(entry)) throw new Error(`scenario ${id}: given.modules entry must be a string or plain object`);
  assertModuleEntryFields(entry, id);
  const name = entryName(entry.module, entry.name);
  ensureModuleName(name, id);
  if (!hasDefinedConfig(entry)) return { name };
  checkConfigValue({ value: entry.config, check: { label: `scenario ${id}: module "${name}" config`, depth: 0, seen: new Set() } });
  return { name, config: entry.config };
}

function moduleEntrySpec(input: { entry: unknown; id: string }): ScenarioModuleSpec {
  if (typeof input.entry !== "string") return objectModuleSpec(input.entry, input.id);
  ensureModuleName(input.entry, input.id);
  return { name: input.entry };
}

export function parseModuleEntries(input: { value: unknown; id: string }): ScenarioModuleSpec[] {
  if (input.value === undefined) return [];
  const entries = asArray({ value: input.value, label: `scenario ${input.id}: given.modules` });
  return entries.map((entry) => moduleEntrySpec({ entry, id: input.id }));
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

interface InboundBaseInput {
  adapter: SandboxAdapter;
  event: Record<string, unknown>;
  id: string;
}

function inboundContent(input: InboundBaseInput): string {
  const value = input.event.content;
  if (value === undefined) return "";
  if (typeof value !== "string") throw new Error(`scenario ${input.id}: when entry "content" must be a string`);
  return value;
}

function inboundMessageFields(input: InboundBaseInput): { id: string; content: string; sender: string; timestamp: number | undefined } {
  return {
    id: requireString({ value: input.event.id, field: "id", id: input.id }),
    content: inboundContent(input),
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
  const agent = host.ctx.get<{ whenIdle?: unknown }>("agent@1");
  if (agent && typeof agent.whenIdle === "function") await agent.whenIdle();
  for (let round = 0; round < 3; round += 1) {
    await host.advance(0);
    await Promise.resolve();
  }
}

function normalizeReplyField(key: string, value: unknown): unknown {
  if (key === "channel" || key === "sender") return typeof value === "string" ? { id: value } : value;
  return value;
}

function normalizeExpectedReply(reply: ScenarioExpectedReply): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(reply as Record<string, unknown>)) {
    if (value !== undefined) normalized[key] = normalizeReplyField(key, value);
  }
  return normalized;
}

function diffValue(input: { path: string; expected: unknown; actual: unknown; diff: ScenarioDiffEntry[] }): void {
  if (Array.isArray(input.expected)) return diffArray({ path: input.path, expected: input.expected, actual: input.actual, diff: input.diff });
  if (isRecord(input.expected)) return diffRecord({ path: input.path, expected: input.expected, actual: input.actual, diff: input.diff });
  if (input.expected !== input.actual) input.diff.push({ path: input.path, kind: "changed", expected: input.expected, actual: input.actual });
}

function diffArray(input: { path: string; expected: unknown[]; actual: unknown; diff: ScenarioDiffEntry[] }): void {
  if (!Array.isArray(input.actual)) {
    input.diff.push({ path: input.path, kind: "changed", expected: input.expected, actual: input.actual });
    return;
  }
  const actualList = input.actual;
  const max = Math.max(input.expected.length, actualList.length);
  for (let index = 0; index < max; index += 1) {
    diffArrayItem({ path: input.path, index, expected: input.expected, actual: actualList, diff: input.diff });
  }
}

function diffArrayItem(input: { path: string; index: number; expected: unknown[]; actual: unknown[]; diff: ScenarioDiffEntry[] }): void {
  const itemPath = `${input.path}[${input.index}]`;
  if (input.index >= input.actual.length) {
    input.diff.push({ path: itemPath, kind: "missing", expected: input.expected[input.index], actual: undefined });
    return;
  }
  if (input.index >= input.expected.length) {
    input.diff.push({ path: itemPath, kind: "extra", expected: undefined, actual: input.actual[input.index] });
    return;
  }
  diffValue({ path: itemPath, expected: input.expected[input.index], actual: input.actual[input.index], diff: input.diff });
}

function diffRecord(input: { path: string; expected: Record<string, unknown>; actual: unknown; diff: ScenarioDiffEntry[] }): void {
  if (!isRecord(input.actual)) {
    input.diff.push({ path: input.path, kind: "changed", expected: input.expected, actual: input.actual });
    return;
  }
  for (const [key, expectedValue] of Object.entries(input.expected)) {
    if (expectedValue === undefined) continue;
    diffRecordField({ path: input.path, key, expected: expectedValue, actual: input.actual, diff: input.diff });
  }
}

function diffRecordField(input: { path: string; key: string; expected: unknown; actual: Record<string, unknown>; diff: ScenarioDiffEntry[] }): void {
  const childPath = `${input.path}.${input.key}`;
  const actualValue = input.actual[input.key];
  if (actualValue === undefined) {
    input.diff.push({ path: childPath, kind: "missing", expected: input.expected, actual: undefined });
    return;
  }
  diffValue({ path: childPath, expected: input.expected, actual: actualValue, diff: input.diff });
}

function diffReplyAt(input: { index: number; expected: ScenarioExpectedReply[]; actual: Message[]; diff: ScenarioDiffEntry[] }): void {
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
  diffValue({ path, expected: normalizeExpectedReply(expectedReply), actual: input.actual[input.index], diff: input.diff });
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
  const expect = validateScenarioExpect(id, raw.expect);
  const parts: ScenarioParts = { id, given, when, expect };
  const moduleName = optionalString(raw.module);
  if (moduleName !== undefined) parts.module = moduleName;
  const title = optionalString(raw.title);
  if (title !== undefined) parts.title = title;
  return parts;
}

function resolveScenarioModules(input: { id: string; specs: ScenarioModuleSpec[]; modules: Record<string, ScenarioModuleFactory> }): ResolvedScenarioModule[] {
  const resolved: ResolvedScenarioModule[] = [];
  for (const spec of input.specs) {
    if (spec.name === "adapter-sandbox") continue;
    const factory = Object.hasOwn(input.modules, spec.name) ? input.modules[spec.name] : undefined;
    if (factory === undefined) throw new Error(`scenario ${input.id}: unknown module "${spec.name}"`);
    resolved.push(spec.config === undefined ? { factory } : { factory, config: spec.config });
  }
  return resolved;
}

function prepareScenario(input: { scenario: ScenarioDocument; options: RunScenarioOptions }): ScenarioSetup {
  const parts = splitScenario(input.scenario);
  const appId = pickString({ primary: parts.given.appId, fallback: input.options.appId, defaultValue: "test-app" });
  const platform = pickString({ primary: parts.given.platform, fallback: input.options.platform, defaultValue: "qq-official" });
  const specs = parseModuleEntries({ value: parts.given.modules, id: parts.id });
  const modules = resolveScenarioModules({ id: parts.id, specs, modules: input.options.modules ?? {} });
  const sendError = parseSendError(parts.given.sendError, parts.id);
  return { parts, appId, platform, modules, sendError };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveActivationTimeout(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_ACTIVATION_TIMEOUT_MS;
}

/** Deadline breach error: distinguishable from module failures so late results stay ignorable. */
class ScenarioDeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioDeadlineError";
  }
}

/**
 * Race `promise` against one shared deadline. The timer is always cleared and
 * a late settlement of the losing promise is swallowed by the race (no
 * unhandled rejection). The post-race wall-clock check closes the microtask
 * hole: an already-resolved promise would otherwise beat a 0ms timer even
 * when the deadline has passed and the scenario would wrongly pass.
 */
async function raceDeadline<T>(input: { promise: Promise<T>; deadline: number; timeoutError: () => Error }): Promise<T> {
  const remaining = Math.max(0, input.deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(input.timeoutError()), remaining);
  });
  try {
    const value = await Promise.race([input.promise, timeout]);
    if (Date.now() >= input.deadline) throw input.timeoutError();
    return value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function waitForFiber(input: { fiber: Fiber; deadline: number; timeoutMs: number; id: string }): Promise<void> {
  try {
    await raceDeadline({
      promise: input.fiber.ready,
      deadline: input.deadline,
      timeoutError: () =>
        new ScenarioDeadlineError(`scenario ${input.id}: module "${input.fiber.name}" activation timed out after ${input.timeoutMs}ms`),
    });
  } catch (error) {
    if (error instanceof ScenarioDeadlineError) throw error;
    throw new Error(`scenario ${input.id}: module "${input.fiber.name}" failed to activate: ${errorText(error)}`);
  }
}

/** Run the module factory under the shared deadline, wrapping failures in readable scenario errors. */
async function createScenarioModule(input: {
  resolved: ResolvedScenarioModule;
  appId: string;
  now: () => number;
  id: string;
  deadline: number;
  timeoutMs: number;
}): Promise<ModuleDefinition> {
  let factoryResult: ModuleDefinition | Promise<ModuleDefinition>;
  try {
    factoryResult = input.resolved.factory({ appId: input.appId, now: input.now, config: input.resolved.config });
  } catch (error) {
    throw new Error(`scenario ${input.id}: module factory failed: ${errorText(error)}`);
  }
  try {
    // Module creation shares the activation deadline: a factory that never
    // settles (or settles after the deadline) must not hang the run past it.
    return await raceDeadline({
      promise: Promise.resolve(factoryResult),
      deadline: input.deadline,
      timeoutError: () =>
        new ScenarioDeadlineError(`scenario ${input.id}: module factory timed out after ${input.timeoutMs}ms`),
    });
  } catch (error) {
    if (error instanceof ScenarioDeadlineError) throw error;
    throw new Error(`scenario ${input.id}: module factory failed: ${errorText(error)}`);
  }
}

async function loadScenarioModule(input: {
  resolved: ResolvedScenarioModule;
  appId: string;
  now: () => number;
  host: TestHost;
  id: string;
  deadline: number;
  timeoutMs: number;
}): Promise<Fiber> {
  const mod = await createScenarioModule(input);
  try {
    return input.host.load(mod);
  } catch (error) {
    throw new Error(`scenario ${input.id}: module load failed: ${errorText(error)}`);
  }
}

interface ScenarioRuntimeInput {
  clock: VirtualClock;
  appId: string;
  platform: string;
  modules: ResolvedScenarioModule[];
  sendError: SendErrorMode | undefined;
  id: string;
  activationTimeoutMs: number;
}

async function createScenarioRuntime(input: ScenarioRuntimeInput): Promise<{ host: TestHost; adapter: SandboxAdapter }> {
  const now = () => input.clock.now();
  const adapter = createSandboxAdapter({ appId: input.appId, platform: input.platform, sendError: createSendError(input.sendError), now });
  const host = createTestHost({ clock: input.clock });
  const deadline = Date.now() + input.activationTimeoutMs;
  try {
    const fibers: Fiber[] = [host.load(adapter.module)];
    for (const resolved of input.modules) {
      fibers.push(
        await loadScenarioModule({
          resolved, appId: input.appId, now, host, id: input.id,
          deadline, timeoutMs: input.activationTimeoutMs,
        }),
      );
    }
    for (const fiber of fibers) await waitForFiber({ fiber, deadline, timeoutMs: input.activationTimeoutMs, id: input.id });
    return { host, adapter };
  } catch (error) {
    // Releasing the host disposes the adapter and every module created before
    // the failure; results that arrive after the deadline are ignored.
    await host.dispose().catch(() => {});
    throw error;
  }
}

function readEventName(event: Record<string, unknown>): string {
  const name = optionalString(event.event);
  if (name === undefined) return "";
  return name;
}

async function executeWhenEvents(input: { host: TestHost; adapter: SandboxAdapter; when: unknown[]; id: string }): Promise<void> {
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
  return sent.map((message, index) => ({ path: `replies[${index}]`, kind: "extra" as const, expected: undefined, actual: message }));
}

function readExpectedReplies(input: { value: unknown; id: string }): ScenarioExpectedReply[] {
  if (input.value === undefined) return [];
  return asArray({ value: input.value, label: `scenario ${input.id}: expect.replies` }) as ScenarioExpectedReply[];
}

function compareSent(input: { expect: Record<string, unknown>; sent: Message[]; id: string }): ScenarioDiffEntry[] {
  if (input.expect.silent === true) return extraReplies(input.sent);
  return diffReplies(readExpectedReplies({ value: input.expect.replies, id: input.id }), input.sent);
}

function buildResult(input: { parts: ScenarioParts; diff: ScenarioDiffEntry[]; actual: Message[] }): ScenarioResult {
  const result: ScenarioResult = { id: input.parts.id, ok: input.diff.length === 0, diff: input.diff, actual: input.actual };
  if (input.parts.module !== undefined) result.module = input.parts.module;
  if (input.parts.title !== undefined) result.title = input.parts.title;
  return result;
}

export async function runScenario(scenario: ScenarioDocument, options: RunScenarioOptions = {}): Promise<ScenarioResult> {
  const setup = prepareScenario({ scenario, options });
  const clock = createVirtualClock(options.startMs ?? 0);
  const runtime = await createScenarioRuntime({
    clock, appId: setup.appId, platform: setup.platform, modules: setup.modules, sendError: setup.sendError,
    id: setup.parts.id, activationTimeoutMs: resolveActivationTimeout(options.activationTimeoutMs),
  });
  try {
    await executeWhenEvents({ host: runtime.host, adapter: runtime.adapter, when: setup.parts.when, id: setup.parts.id });
    const sent = [...runtime.host.sent];
    const diff = compareSent({ expect: setup.parts.expect, sent, id: setup.parts.id });
    return buildResult({ parts: setup.parts, diff, actual: sent });
  } finally {
    await runtime.host.dispose();
  }
}
