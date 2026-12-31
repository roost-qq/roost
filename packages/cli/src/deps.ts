// SPDX-License-Identifier: MPL-2.0
/**
 * `roost deps` and `roost module pin/unpin` — lockfile-backed dependency cleanup commands.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  applyCleanupPlan,
  cleanupPlanMatches,
  createGraph,
  planAutoremove,
  planCleanup,
  removeNodes,
  validateCleanupEntries,
  validateGraphRemoval,
  why,
  type DependencyEdge,
  type DependencyGraph,
} from "@roost/depot";

const LOCK_FILE = "roost.lock.json";
const DEFAULT_DATA_DIR = "./.roost-data";
const DEFAULT_RETENTION_DAYS = 30;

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null) return false;
  if (typeof value !== "object") return false;
  return !Array.isArray(value);
}

function normalizeLock(raw: unknown): LockFile {
  if (!isPlainRecord(raw)) return emptyLock();
  const data = raw;
  return {
    ...data,
    explicit: pickArray<string>({ data, key: "explicit" }),
    pinned: pickArray<string>({ data, key: "pinned" }),
    edges: pickArray<DependencyEdge>({ data, key: "edges" }),
    installed: pickArray<LockEntry>({ data, key: "installed" }),
  } as unknown as LockFile;
}

/**
 * Corruption present in the raw lock file that normalization silently coerced.
 * Writes must fail closed on these: a forced cleanup or pin would otherwise
 * persist the normalized (emptied) shape and destroy the original field.
 */
const lockProvenance = new WeakMap<LockFile, string | null>();

function detectRawLockCorruption(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return "lock file root is not a JSON object";
  for (const key of ["explicit", "pinned", "edges", "installed"] as const) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (!Array.isArray(value)) return `lock field "${key}" must be an array`;
  }
  return null;
}

export function readLock(dataDir: string): LockFile {
  const file = join(dataDir, LOCK_FILE);
  if (!existsSync(file)) return emptyLock();
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const lock = normalizeLock(raw);
  lockProvenance.set(lock, detectRawLockCorruption(raw));
  return lock;
}

export function writeLock(dataDir: string, lock: LockFile): void {
  mkdirSync(dataDir, { recursive: true });
  const target = join(dataDir, LOCK_FILE);
  const temp = join(dataDir, `.${LOCK_FILE}.${process.pid}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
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
  const corruption = lockProvenance.get(lock);
  if (corruption !== undefined && corruption !== null) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-008",
      message: `refusing to write lock file: ${corruption}; fix the lock file manually before running destructive commands`,
    });
    return false;
  }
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
  const graph = createGraph(lock);
  const plan = planAutoremove(graph);
  const isDryRun = isDryRunRequest(request);
  if (!isDryRun && plan.remove.length > 0) {
    const next = removeNodes(graph, plan.remove);
    const invalid = validateGraphRemoval(graph, next, plan.remove);
    if (invalid) {
      writeError({ json: context.json, code: "ROOST-E-CLI-008", message: `cannot apply autoremove: ${invalid}` });
      return 2;
    }
    lock.explicit = next.explicit;
    lock.pinned = next.pinned;
    lock.edges = next.edges;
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

function validateCleanupApplication(input: { lock: LockFile; planned: Array<{ name: string; version: string }>; removed: LockEntry[] }): string | null {
  const arrays = [input.lock.explicit, input.lock.pinned, input.lock.edges, input.lock.installed];
  if (arrays.some((value) => !Array.isArray(value))) return "lock arrays are malformed";
  const entriesError = validateCleanupEntries(input.lock.installed);
  if (entriesError) return entriesError;
  return cleanupPlanMatches(input.planned, input.removed) ? null : "planned cleanup set does not match removed entries";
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
    const application = applyCleanupPlan(lock.installed, planned);
    const invalid = validateCleanupApplication({ lock, planned, removed: application.removed });
    if (invalid) {
      writeError({ json: context.json, code: "ROOST-E-CLI-008", message: `cannot apply cleanup: ${invalid}` });
      return 2;
    }
    lock.installed = application.kept;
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
