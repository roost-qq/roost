// SPDX-License-Identifier: MPL-2.0
/**
 * `roost deps` and `roost module pin/unpin` — lockfile-backed dependency cleanup commands.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createGraph,
  planAutoremove,
  planCleanup,
  why,
  type DependencyEdge,
  type DependencyGraph,
} from "@roost/depot";

const LOCK_FILE = "roost.lock.json";
const DEFAULT_DATA_DIR = "./.roost-data";
const DEFAULT_RETENTION_DAYS = 30;
const MS_PER_DAY = 86400000;

export interface LockEntry {
  name: string;
  version: string;
  createdAt: number;
}

export interface LockFile {
  explicit: string[];
  pinned: string[];
  edges: DependencyEdge[];
  installed: LockEntry[];
}

export interface DepsCliRequest {
  sub?: string;
  arg?: string;
  json?: boolean;
  dryRun?: boolean;
  force?: boolean;
  retentionDays?: number;
  dataDir?: string;
  cwd?: string;
}

export interface ModulePinRequest {
  action: "pin" | "unpin";
  name?: string;
  json?: boolean;
  dataDir?: string;
  cwd?: string;
}

interface CliContext {
  json: boolean;
  dataDir: string;
}

interface ErrorInput {
  json: boolean;
  code: string;
  message: string;
}

function emptyLock(): LockFile {
  return { explicit: [], pinned: [], edges: [], installed: [] };
}

function pickArray<T>(input: { data: Record<string, unknown>; key: string }): T[] {
  const value = input.data[input.key];
  return Array.isArray(value) ? (value as T[]) : [];
}

function normalizeLock(raw: unknown): LockFile {
  const data = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    explicit: pickArray<string>({ data, key: "explicit" }),
    pinned: pickArray<string>({ data, key: "pinned" }),
    edges: pickArray<DependencyEdge>({ data, key: "edges" }),
    installed: pickArray<LockEntry>({ data, key: "installed" }),
  };
}

export function readLock(dataDir: string): LockFile {
  const file = join(dataDir, LOCK_FILE);
  if (!existsSync(file)) return emptyLock();
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  return normalizeLock(raw);
}

export function writeLock(dataDir: string, lock: LockFile): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}

function errorMessage(error: unknown): string {
  return String(error);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function writeError(input: ErrorInput): void {
  const { json, code, message } = input;
  process.stderr.write(
    json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`,
  );
}

function resolveDataDir(request: { dataDir?: string; cwd?: string }): string {
  const cwd = request.cwd ?? process.cwd();
  const configured = request.dataDir ?? process.env.ROOST_DATA_DIR ?? DEFAULT_DATA_DIR;
  return resolve(cwd, configured);
}

function loadLock(context: CliContext): LockFile | null {
  try {
    return readLock(context.dataDir);
  } catch (error) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-008",
      message: `cannot read lock file: ${errorMessage(error)}`,
    });
    return null;
  }
}

function saveLock(context: CliContext, lock: LockFile): boolean {
  try {
    writeLock(context.dataDir, lock);
    return true;
  } catch (error) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-008",
      message: `cannot write lock file: ${errorMessage(error)}`,
    });
    return false;
  }
}

function collectInUse(graph: DependencyGraph): string[] {
  const names = new Set<string>([...graph.explicit, ...graph.pinned]);
  for (const edge of graph.edges) {
    names.add(edge.from);
    names.add(edge.to);
  }
  return [...names];
}

function isDryRunRequest(request: DepsCliRequest): boolean {
  return !(request.force === true && request.dryRun !== true);
}

function writeAutoremoveText(input: { plan: { remove: string[]; keep: string[] }; isDryRun: boolean }): void {
  const { plan, isDryRun } = input;
  for (const name of plan.remove) process.stdout.write(`remove ${name}\n`);
  for (const name of plan.keep) process.stdout.write(`keep ${name}\n`);
  if (plan.remove.length === 0) {
    process.stdout.write("no orphaned modules\n");
    return;
  }
  const verb = isDryRun ? "would be removed" : "removed";
  process.stdout.write(`${plan.remove.length} module(s) ${verb}\n`);
}

function writeCleanupText(input: { items: Array<{ name: string; version: string }>; isDryRun: boolean }): void {
  const { items, isDryRun } = input;
  for (const item of items) process.stdout.write(`remove ${item.name}@${item.version}\n`);
  if (items.length === 0) {
    process.stdout.write("no expired installed entries\n");
    return;
  }
  const verb = isDryRun ? "would be removed" : "removed";
  process.stdout.write(`${items.length} installed entry(ies) ${verb}\n`);
}

function runWhy(request: DepsCliRequest, context: CliContext): number {
  if (!request.arg) {
    writeError({ json: context.json, code: "ROOST-E-CLI-007", message: "roost deps why requires a module name" });
    return 1;
  }
  const lock = loadLock(context);
  if (!lock) return 2;
  const chain = why(createGraph(lock), request.arg);
  if (chain.length === 0) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-007",
      message: `module "${request.arg}" is not referenced by any explicit dependency`,
    });
    return 1;
  }
  if (context.json) writeJson({ ok: true, name: request.arg, chain });
  else process.stdout.write(`${chain.join(" -> ")}\n`);
  return 0;
}

function runAutoremove(request: DepsCliRequest, context: CliContext): number {
  const lock = loadLock(context);
  if (!lock) return 2;
  const plan = planAutoremove(createGraph(lock));
  const isDryRun = isDryRunRequest(request);
  if (!isDryRun && plan.remove.length > 0) {
    const removeSet = new Set(plan.remove);
    lock.edges = lock.edges.filter((edge) => !removeSet.has(edge.to));
    if (!saveLock(context, lock)) return 2;
  }
  if (context.json) writeJson({ ok: true, dryRun: isDryRun, remove: plan.remove, keep: plan.keep });
  else writeAutoremoveText({ plan, isDryRun });
  return 0;
}

function parseRetentionDays(raw: number | undefined): number | null {
  if (raw === undefined) return DEFAULT_RETENTION_DAYS;
  if (!Number.isFinite(raw) || raw < 0) return null;
  return raw;
}

function applyCleanup(input: { lock: LockFile; now: number; retentionDays: number; inUse: string[] }): void {
  const cutoff = input.now - input.retentionDays * MS_PER_DAY;
  const inUseSet = new Set(input.inUse);
  input.lock.installed = input.lock.installed.filter(
    (entry) => entry.createdAt >= cutoff || inUseSet.has(entry.name),
  );
}

function runCleanup(request: DepsCliRequest, context: CliContext): number {
  const retentionDays = parseRetentionDays(request.retentionDays);
  if (retentionDays === null) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-007",
      message: "invalid --retention-days value; expected a non-negative number",
    });
    return 1;
  }
  const lock = loadLock(context);
  if (!lock) return 2;
  const inUse = collectInUse(createGraph(lock));
  const now = Date.now();
  const planned = planCleanup(lock.installed, { now, retentionDays, inUse });
  const isDryRun = isDryRunRequest(request);
  if (!isDryRun && planned.length > 0) {
    applyCleanup({ lock, now, retentionDays, inUse });
    if (!saveLock(context, lock)) return 2;
  }
  if (context.json) writeJson({ ok: true, dryRun: isDryRun, retentionDays, remove: planned });
  else writeCleanupText({ items: planned, isDryRun });
  return 0;
}

export function runDepsCli(request: DepsCliRequest): number {
  const context: CliContext = { json: request.json === true, dataDir: resolveDataDir(request) };
  if (request.sub === "why") return runWhy(request, context);
  if (request.sub === "autoremove") return runAutoremove(request, context);
  if (request.sub === "cleanup") return runCleanup(request, context);
  writeError({ json: context.json, code: "ROOST-E-CLI-007", message: `unknown deps command: ${request.sub ?? ""}` });
  return 2;
}

export function runModulePinCli(request: ModulePinRequest): number {
  const context: CliContext = { json: request.json === true, dataDir: resolveDataDir(request) };
  const name = request.name;
  if (!name) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-007",
      message: `roost module ${request.action} requires a module name`,
    });
    return 1;
  }
  const lock = loadLock(context);
  if (!lock) return 2;
  const pinned = new Set(lock.pinned);
  if (request.action === "pin") pinned.add(name);
  else pinned.delete(name);
  lock.pinned = [...pinned].sort();
  if (!saveLock(context, lock)) return 2;
  if (context.json) writeJson({ ok: true, action: request.action, name, pinned: lock.pinned });
  else process.stdout.write(`${request.action === "pin" ? "pinned" : "unpinned"} ${name}\n`);
  return 0;
}
