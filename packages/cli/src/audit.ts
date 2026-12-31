// SPDX-License-Identifier: MPL-2.0
/**
 * `roost audit --tests` — audits the CLI command catalog, scenario YAML
 * assertions, five-category coverage and scenario registration.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseScenarioYaml, type ScenarioDocument } from "@roost/test-kit";
import { CLI_COMMANDS, renderCommandsJson, type CliCommandSpec } from "./catalog.js";

const SCENARIO_CATEGORIES = ["正常", "边界", "权限拒绝", "故障降级", "模块交互"] as const;
const PERMISSION_DENIED = "权限拒绝";
const CATALOG_REL = "docs/commands.json";

export interface AuditOptions {
  cwd?: string;
  dir?: string;
  catalog?: readonly CliCommandSpec[];
}

export interface AuditCliOptions extends AuditOptions {
  tests?: boolean;
  json?: boolean;
}

export interface AuditCheck {
  name: string;
  ok: boolean;
  violations: string[];
}

export interface AuditSummary {
  scenarios: number;
  modules: number;
  commands: number;
  violations: number;
}

export interface AuditReport {
  ok: boolean;
  checks: AuditCheck[];
  summary: AuditSummary;
}

interface ScannedScenario {
  rel: string;
  module: string;
  text: string;
  doc?: ScenarioDocument;
}

interface ScenarioScan {
  files: ScannedScenario[];
  violations: string[];
  ids: Set<string>;
  modules: Map<string, ScannedScenario[]>;
}

interface TableRow {
  line: number;
  id: string;
  category: string;
  normalizedCategory: string | null;
  file: string;
  note: string;
}

interface TableParseResult {
  rows: TableRow[];
  violations: string[];
}

interface ViolationSink {
  violations: string[];
}

interface ClassesResult {
  violations: string[];
}

interface CatalogResult {
  check: AuditCheck;
  commands: number;
}

interface TestRefInput extends ViolationSink {
  cwd: string;
  docRel: string;
  command: string;
  ref: unknown;
}

interface CommandEntryInput extends ViolationSink {
  cwd: string;
  docRel: string;
  entry: unknown;
  scenarioIds: Set<string>;
}

interface ScenarioRefInput extends ViolationSink {
  docRel: string;
  command: string;
  scenarios: unknown;
  scenarioIds: Set<string>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function relPath(input: { cwd: string; file: string }): string {
  return toPosix(relative(input.cwd, input.file));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findLineNumber(input: { text: string; pattern: RegExp }): number {
  const lines = input.text.split(/\r?\n/);
  const index = lines.findIndex((line) => input.pattern.test(line));
  return index === -1 ? 1 : index + 1;
}

function stripBackticks(input: { value: string }): string {
  return input.value.trim().replace(/^`+|`+$/g, "").trim();
}

function collectScenarioFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      files.push(...collectScenarioFiles(full));
      continue;
    }
    if (name.endsWith(".scenario.yaml") || name.endsWith(".scenario.yml")) files.push(full);
  }
  return files;
}

function hasInvalidSilent(input: { expect: Record<string, unknown> }): boolean {
  if (!Object.prototype.hasOwnProperty.call(input.expect, "silent")) return false;
  return typeof input.expect.silent !== "boolean";
}

function validateReplies(input: { expect: Record<string, unknown> }): string[] {
  const { expect } = input;
  const replies = expect.replies;
  if (Array.isArray(replies)) {
    if (replies.length > 0) return [];
    return ["expect.replies 为空数组，不得视为有效断言"];
  }
  if (expect.silent === false) return ["expect 仅 silent:false 且缺少非空 replies，不得视为有效断言"];
  if (!Object.prototype.hasOwnProperty.call(expect, "replies")) return ["expect 缺少有效断言（需要非空 replies 或 silent:true）"];
  return ["expect.replies 必须为非空数组"];
}

function validateExpect(expect: unknown): string[] {
  if (!isPlainObject(expect)) return ["expect 必须为非空对象"];
  if (Object.keys(expect).length === 0) return ["expect 不得为空对象"];
  if (hasInvalidSilent({ expect })) return ["expect.silent 必须为布尔值"];
  if (expect.silent === true) return [];
  return validateReplies({ expect });
}

function scenarioModuleName(input: { scenariosDir: string; abs: string; doc?: ScenarioDocument }): string {
  const rel = toPosix(relative(input.scenariosDir, input.abs));
  const slash = rel.indexOf("/");
  if (slash !== -1) return rel.slice(0, slash);
  const moduleName = input.doc?.module;
  if (typeof moduleName !== "string") return "(root)";
  return moduleName.length > 0 ? moduleName : "(root)";
}

function checkScenarioIdentity(input: {
  rel: string;
  text: string;
  doc: ScenarioDocument;
  ids: Set<string>;
  firstFiles: Map<string, string>;
  violations: string[];
}): void {
  const { rel, text, doc, ids, firstFiles, violations } = input;
  const id = doc.id;
  if (typeof id !== "string" || id.trim().length === 0) {
    violations.push(`${rel}:1 缺少场景 id`);
    return;
  }
  const first = firstFiles.get(id);
  if (first !== undefined) {
    const line = findLineNumber({ text, pattern: /^id\s*:/m });
    violations.push(`${rel}:${line} 场景 id ${id} 重复（首次出现于 ${first}）`);
    return;
  }
  firstFiles.set(id, rel);
  ids.add(id);
  const expectLine = findLineNumber({ text, pattern: /^expect\s*:/m });
  for (const message of validateExpect(doc.expect)) {
    violations.push(`${rel}:${expectLine} 场景 ${id} ${message}`);
  }
}

function scanScenarios(input: { cwd: string; scenariosDir: string }): ScenarioScan {
  const { cwd, scenariosDir } = input;
  const scan: ScenarioScan = { files: [], violations: [], ids: new Set(), modules: new Map() };
  let absFiles: string[];
  try {
    absFiles = collectScenarioFiles(scenariosDir);
  } catch (error) {
    const display = relPath({ cwd, file: scenariosDir }) || scenariosDir;
    scan.violations.push(`${display}:1 无法读取场景目录: ${errorMessage(error)}`);
    return scan;
  }
  const firstFiles = new Map<string, string>();
  for (const abs of absFiles) {
    const rel = relPath({ cwd, file: abs });
    let text = "";
    let doc: ScenarioDocument | undefined;
    try {
      text = readFileSync(abs, "utf8");
      doc = parseScenarioYaml(text, rel);
    } catch (error) {
      const message = errorMessage(error);
      scan.violations.push(message.startsWith(`${rel}:`) ? message : `${rel}:1 解析失败: ${message}`);
    }
    const entry: ScannedScenario = { rel, module: scenarioModuleName({ scenariosDir, abs, doc }), text, doc };
    if (doc) {
      checkScenarioIdentity({ rel, text, doc, ids: scan.ids, firstFiles, violations: scan.violations });
    }
    scan.files.push(entry);
    const bucket = scan.modules.get(entry.module) ?? [];
    bucket.push(entry);
    scan.modules.set(entry.module, bucket);
  }
  return scan;
}

function normalizeCategory(raw: string): string | null {
  if (raw === PERMISSION_DENIED) return PERMISSION_DENIED;
  if (raw.startsWith(`${PERMISSION_DENIED}/`)) return PERMISSION_DENIED;
  return (SCENARIO_CATEGORIES as readonly string[]).includes(raw) ? raw : null;
}

function parseTableCells(input: { line: string }): string[] {
  return input.line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparator(input: { cells: string[] }): boolean {
  if (input.cells.length === 0) return false;
  return input.cells.every((cell) => /^:?-+:?$/.test(cell));
}

function collectTableLines(input: { lines: string[]; heading: number }): Array<{ line: string; lineNumber: number }> {
  const collected: Array<{ line: string; lineNumber: number }> = [];
  let started = false;
  for (let index = input.heading + 1; index < input.lines.length; index += 1) {
    const line = input.lines[index] ?? "";
    if (!line.trim().startsWith("|")) {
      if (started) break;
      continue;
    }
    started = true;
    collected.push({ line, lineNumber: index + 1 });
  }
  return collected;
}

function parseTableRow(input: {
  line: string;
  lineNumber: number;
  relReadme: string;
  violations: string[];
}): TableRow | null {
  const { line, lineNumber, relReadme, violations } = input;
  const cells = parseTableCells({ line });
  if (cells[0] === "id" || isTableSeparator({ cells })) return null;
  if (cells.length < 4) {
    violations.push(`${relReadme}:${lineNumber} 表格行需要 4 列（id、类别、文件、说明）`);
    return null;
  }
  const id = stripBackticks({ value: cells[0] ?? "" });
  const category = stripBackticks({ value: cells[1] ?? "" });
  const file = stripBackticks({ value: cells[2] ?? "" });
  const note = cells[3] ?? "";
  if (id.length === 0) {
    violations.push(`${relReadme}:${lineNumber} 表格行缺少 id 或文件`);
    return null;
  }
  if (file.length === 0) {
    violations.push(`${relReadme}:${lineNumber} 表格行缺少 id 或文件`);
    return null;
  }
  const normalizedCategory = normalizeCategory(category);
  if (normalizedCategory === null) {
    violations.push(`${relReadme}:${lineNumber} 场景 ${id} 类别非法: ${category}`);
  }
  return { line: lineNumber, id, category, normalizedCategory, file: toPosix(file), note };
}

function parseScenarioTable(input: { text: string; relReadme: string }): TableParseResult {
  const { text, relReadme } = input;
  const lines = text.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^##\s+场景清单/.test(line.trim()));
  if (heading === -1) return { rows: [], violations: [`${relReadme}:1 未找到「场景清单」表格`] };
  const result: TableParseResult = { rows: [], violations: [] };
  for (const entry of collectTableLines({ lines, heading })) {
    const row = parseTableRow({ ...entry, relReadme, violations: result.violations });
    if (row) result.rows.push(row);
  }
  if (result.rows.length === 0 && result.violations.length === 0) {
    result.violations.push(`${relReadme}:1 场景清单为空`);
  }
  return result;
}

function isPlaceholderScenario(input: { entry: ScannedScenario; row: TableRow }): boolean {
  if (input.row.note.includes("占位")) return true;
  const title = input.entry.doc?.title;
  if (typeof title !== "string") return false;
  return title.includes("占位");
}

function hasNonEmptyWhen(input: { doc: ScenarioDocument }): boolean {
  if (!Array.isArray(input.doc.when)) return false;
  return input.doc.when.length > 0;
}

function hasNegativeExpectation(expect: unknown): boolean {
  if (!isPlainObject(expect)) return false;
  if (expect.silent === true) return true;
  if (!Array.isArray(expect.replies)) return false;
  return expect.replies.length > 0;
}

function isRealNegativeScenario(input: { entry: ScannedScenario; row: TableRow }): boolean {
  const doc = input.entry.doc;
  if (!doc) return false;
  if (isPlaceholderScenario(input)) return false;
  if (!hasNonEmptyWhen({ doc })) return false;
  return hasNegativeExpectation(doc.expect);
}

function checkTableRows(input: {
  readmeRel: string;
  rows: TableRow[];
  violations: string[];
}): Map<string, TableRow> {
  const { readmeRel, rows, violations } = input;
  const fileMap = new Map<string, TableRow>();
  const seenIds = new Set<string>();
  for (const row of rows) {
    if (seenIds.has(row.id)) violations.push(`${readmeRel}:${row.line} 清单中场景 id ${row.id} 重复`);
    seenIds.add(row.id);
    if (fileMap.has(row.file)) {
      violations.push(`${readmeRel}:${row.line} 清单中场景文件重复登记: ${row.file}`);
      continue;
    }
    fileMap.set(row.file, row);
  }
  return fileMap;
}

function collectModuleCategories(input: {
  entries: ScannedScenario[];
  rowsByFile: Map<string, TableRow>;
}): Set<string> {
  const categories = new Set<string>();
  for (const entry of input.entries) {
    const category = input.rowsByFile.get(entry.rel)?.normalizedCategory;
    if (category) categories.add(category);
  }
  return categories;
}

function hasRealNegativeScenario(input: {
  entries: ScannedScenario[];
  rowsByFile: Map<string, TableRow>;
}): boolean {
  for (const entry of input.entries) {
    const row = input.rowsByFile.get(entry.rel);
    if (!row) continue;
    if (row.normalizedCategory !== PERMISSION_DENIED) continue;
    if (isRealNegativeScenario({ entry, row })) return true;
  }
  return false;
}

function checkModuleCoverage(input: {
  scan: ScenarioScan;
  rowsByFile: Map<string, TableRow>;
  violations: string[];
}): void {
  const { scan, rowsByFile, violations } = input;
  const modules = [...scan.modules.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [module, entries] of modules) {
    const categories = collectModuleCategories({ entries, rowsByFile });
    const missing = SCENARIO_CATEGORIES.filter((category) => !categories.has(category));
    if (missing.length > 0) violations.push(`模块 ${module} 缺少场景类别: ${missing.join("、")}`);
    if (!hasRealNegativeScenario({ entries, rowsByFile })) {
      violations.push(`模块 ${module} 缺少真实负向场景（权限拒绝* 且 when 非空、expect 为 silent:true 或非空 replies，且非占位）`);
    }
  }
}

function readScenarioReadme(input: {
  scenariosDir: string;
  readmeRel: string;
  violations: string[];
}): string | null {
  try {
    return readFileSync(join(input.scenariosDir, "README.md"), "utf8");
  } catch (error) {
    input.violations.push(`${input.readmeRel}:1 无法读取场景清单: ${errorMessage(error)}`);
    return null;
  }
}

function checkScenarioFilesRegistered(input: {
  scan: ScenarioScan;
  rowsByFile: Map<string, TableRow>;
  readmeRel: string;
  violations: string[];
}): void {
  for (const entry of input.scan.files) {
    if (input.rowsByFile.has(entry.rel)) continue;
    input.violations.push(`${entry.rel}:1 场景未在 ${input.readmeRel} 场景清单登记`);
  }
}

function idMismatch(input: { yamlId: unknown; tableId: string }): boolean {
  if (typeof input.yamlId !== "string") return false;
  if (input.yamlId.length === 0) return false;
  return input.yamlId !== input.tableId;
}

function checkScenarioRowMatches(input: {
  table: TableParseResult;
  scannedByRel: Map<string, ScannedScenario>;
  readmeRel: string;
  violations: string[];
}): void {
  for (const row of input.table.rows) {
    const entry = input.scannedByRel.get(row.file);
    if (!entry) {
      input.violations.push(`${input.readmeRel}:${row.line} 登记的 scenario 文件不存在: ${row.file}`);
      continue;
    }
    if (idMismatch({ yamlId: entry.doc?.id, tableId: row.id })) {
      input.violations.push(
        `${entry.rel}:1 场景 id 与 ${input.readmeRel}:${row.line} 不一致（YAML ${String(entry.doc?.id)}，清单 ${row.id}）`,
      );
    }
  }
}

function checkScenarioClasses(input: {
  cwd: string;
  scenariosDir: string;
  scan: ScenarioScan;
}): ClassesResult {
  const { cwd, scenariosDir, scan } = input;
  const violations: string[] = [];
  const readmeRel = relPath({ cwd, file: join(scenariosDir, "README.md") });
  const text = readScenarioReadme({ scenariosDir, readmeRel, violations });
  if (text === null) return { violations };
  const table = parseScenarioTable({ text, relReadme: readmeRel });
  violations.push(...table.violations);
  const rowsByFile = checkTableRows({ readmeRel, rows: table.rows, violations });
  const scannedByRel = new Map(scan.files.map((entry) => [entry.rel, entry]));
  checkScenarioFilesRegistered({ scan, rowsByFile, readmeRel, violations });
  checkScenarioRowMatches({ table, scannedByRel, readmeRel, violations });
  checkModuleCoverage({ scan, rowsByFile, violations });
  return { violations };
}

function isSafeSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  if (segment === "..") return false;
  return segment !== ".";
}

function isSafeRelativeRef(ref: string): boolean {
  if (ref.length === 0) return false;
  if (ref.includes("\\")) return false;
  if (isAbsolute(ref)) return false;
  if (/^[A-Za-z]:/.test(ref)) return false;
  return ref.split("/").every(isSafeSegment);
}

function isInsideCwd(input: { cwd: string; target: string }): boolean {
  const resolved = resolve(input.cwd, input.target);
  return resolved === input.cwd || resolved.startsWith(`${input.cwd}${sep}`);
}

function isAllowedTestFile(input: { cwd: string; file: string }): boolean {
  if (!isSafeRelativeRef(input.file)) return false;
  return isInsideCwd({ cwd: input.cwd, target: input.file });
}

function isExistingFile(file: string): boolean {
  if (!existsSync(file)) return false;
  return statSync(file).isFile();
}

function readTestRefFile(ref: unknown): string | null {
  if (!isPlainObject(ref)) return null;
  if (typeof ref.file !== "string") return null;
  if (ref.file.length === 0) return null;
  return ref.file;
}

function validateTestRefName(input: {
  docRel: string;
  command: string;
  ref: Record<string, unknown>;
  file: string;
  abs: string;
  violations: string[];
}): void {
  const { docRel, command, ref, file, abs, violations } = input;
  if (!Object.prototype.hasOwnProperty.call(ref, "name")) return;
  if (typeof ref.name !== "string") {
    violations.push(`${docRel}:1 命令 ${command} 测试引用 name 不得为空`);
    return;
  }
  if (ref.name.trim().length === 0) {
    violations.push(`${docRel}:1 命令 ${command} 测试引用 name 不得为空`);
    return;
  }
  const text = readFileSync(abs, "utf8");
  if (text.includes(ref.name)) return;
  violations.push(`${docRel}:1 命令 ${command} 测试引用未命中测试名 "${ref.name}"（${file}）`);
}

function validateTestRef(input: TestRefInput): void {
  const { cwd, docRel, command, ref, violations } = input;
  const file = readTestRefFile(ref);
  if (!file) {
    violations.push(`${docRel}:1 命令 ${command} 测试引用缺少 file`);
    return;
  }
  if (!isAllowedTestFile({ cwd, file })) {
    violations.push(`${docRel}:1 命令 ${command} 测试引用路径越界: ${file}`);
    return;
  }
  const abs = resolve(cwd, file);
  if (!isExistingFile(abs)) {
    violations.push(`${docRel}:1 命令 ${command} 测试引用文件不存在: ${file}`);
    return;
  }
  validateTestRefName({ docRel, command, ref: ref as Record<string, unknown>, file, abs, violations });
}

function validateScenarioRefs(input: ScenarioRefInput): void {
  const { docRel, command, scenarios, scenarioIds, violations } = input;
  if (!Array.isArray(scenarios)) {
    violations.push(`${docRel}:1 命令 ${command} scenarios 必须为数组`);
    return;
  }
  for (const id of scenarios) {
    if (typeof id !== "string") {
      violations.push(`${docRel}:1 命令 ${command} 场景引用不存在: ${String(id)}`);
      continue;
    }
    if (!scenarioIds.has(id)) {
      violations.push(`${docRel}:1 命令 ${command} 场景引用不存在: ${id}`);
    }
  }
}

function readCommandName(entry: unknown): string | null {
  if (!isPlainObject(entry)) return null;
  if (typeof entry.command !== "string") return null;
  if (entry.command.length === 0) return null;
  return entry.command;
}

function validateCommandEntry(input: CommandEntryInput): void {
  const { cwd, docRel, entry, scenarioIds, violations } = input;
  const command = readCommandName(entry);
  if (!command) {
    violations.push(`${docRel}:1 命令条目缺少 command`);
    return;
  }
  const tests = (entry as Record<string, unknown>).tests;
  if (!Array.isArray(tests) || tests.length === 0) {
    violations.push(`${docRel}:1 命令 ${command} 缺少测试引用`);
  } else {
    for (const ref of tests) validateTestRef({ cwd, docRel, command, ref, violations });
  }
  const scenarios = (entry as Record<string, unknown>).scenarios;
  if (scenarios !== undefined) {
    validateScenarioRefs({ docRel, command, scenarios, scenarioIds, violations });
  }
}

function hasCommandsShape(value: unknown): value is { commands: unknown[] } {
  if (!isPlainObject(value)) return false;
  if (value.schemaVersion !== 1) return false;
  return Array.isArray(value.commands);
}

function parseCommandsFile(input: { text: string; docRel: string; violations: string[] }): unknown[] | null {
  const { text, docRel, violations } = input;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    violations.push(`${docRel}:1 JSON 解析失败: ${errorMessage(error)}`);
    return null;
  }
  if (!hasCommandsShape(parsed)) {
    violations.push(`${docRel}:1 结构非法（需要 schemaVersion:1 与 commands 数组）`);
    return null;
  }
  return parsed.commands;
}

function checkCommandsCatalog(input: {
  cwd: string;
  catalog: readonly CliCommandSpec[];
  scenarioIds: Set<string>;
}): CatalogResult {
  const { cwd, catalog, scenarioIds } = input;
  const violations: string[] = [];
  let text = "";
  try {
    text = readFileSync(join(cwd, "docs", "commands.json"), "utf8");
  } catch {
    violations.push(`${CATALOG_REL}:1 文件不存在（请运行 pnpm gen:commands）`);
    return { check: { name: "commands-catalog", ok: false, violations }, commands: 0 };
  }
  if (text !== renderCommandsJson(catalog)) {
    violations.push(`${CATALOG_REL}:1 与 CLI 命令目录不一致（不得手改，请运行 pnpm gen:commands）`);
  }
  const entries = parseCommandsFile({ text, docRel: CATALOG_REL, violations });
  if (entries) {
    for (const entry of entries) {
      validateCommandEntry({ cwd, docRel: CATALOG_REL, entry, scenarioIds, violations });
    }
  }
  return {
    check: { name: "commands-catalog", ok: violations.length === 0, violations },
    commands: entries ? entries.length : 0,
  };
}

export function runAudit(options: AuditOptions = {}): AuditReport {
  const cwd = resolve(options.cwd ?? process.cwd());
  const scenariosDir = resolve(cwd, options.dir ?? "scenarios");
  const catalog = options.catalog ?? CLI_COMMANDS;
  const scan = scanScenarios({ cwd, scenariosDir });
  const catalogResult = checkCommandsCatalog({ cwd, catalog, scenarioIds: scan.ids });
  const classes = checkScenarioClasses({ cwd, scenariosDir, scan });
  const scenariosCheck: AuditCheck = {
    name: "scenarios",
    ok: scan.violations.length === 0,
    violations: scan.violations,
  };
  const classesCheck: AuditCheck = {
    name: "scenario-classes",
    ok: classes.violations.length === 0,
    violations: classes.violations,
  };
  const countViolations: string[] = [];
  if (scan.files.length === 0) {
    if (scan.violations.length === 0) {
      countViolations.push(`${relPath({ cwd, file: scenariosDir }) || "scenarios"}:1 未找到任何场景文件`);
    }
  }
  if (!scenariosCheck.ok) countViolations.push("scenarios 检查未通过");
  if (!classesCheck.ok) countViolations.push("scenario-classes 检查未通过");
  const countCheck: AuditCheck = {
    name: "scenario-count",
    ok: countViolations.length === 0,
    violations: countViolations,
  };
  const checks = [catalogResult.check, scenariosCheck, classesCheck, countCheck];
  const violations = checks.reduce((sum, check) => sum + check.violations.length, 0);
  return {
    ok: checks.every((check) => check.ok),
    checks,
    summary: {
      scenarios: scan.files.length,
      modules: scan.modules.size,
      commands: catalogResult.commands,
      violations,
    },
  };
}

function writeCliError(input: { json: boolean; code: string; message: string }): void {
  const { json, code, message } = input;
  process.stderr.write(
    json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`,
  );
}

function writeAuditReport(input: { report: AuditReport; json: boolean }): void {
  const { report, json } = input;
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  for (const check of report.checks) {
    process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.name}\n`);
    for (const violation of check.violations) process.stdout.write(`  ${violation}\n`);
  }
  const failed = report.checks.filter((check) => !check.ok).length;
  process.stdout.write(report.ok ? "audit --tests OK\n" : `audit --tests FAILED (${failed}/${report.checks.length})\n`);
}

export function runAuditCli(options: AuditCliOptions = {}): number {
  const json = options.json === true;
  if (options.tests !== true) {
    writeCliError({ json, code: "ROOST-E-CLI-003", message: "roost audit requires --tests" });
    return 2;
  }
  const report = runAudit({ cwd: options.cwd, dir: options.dir, catalog: options.catalog });
  writeAuditReport({ report, json });
  return report.ok ? 0 : 1;
}
