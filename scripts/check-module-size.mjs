#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript/sync";
import { SyntaxKind } from "typescript/ast";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BASE_PACKAGES = new Set(["kernel", "sdk", "depot", "host-node"]);
const BASE_BUDGET = { maxSrcLines: 1200, maxFiles: 12, maxExports: 30 };
const OTHER_BUDGET = { maxSrcLines: 2000, maxFiles: 12, maxExports: 30 };
const BUDGET_KEYS = ["maxSrcLines", "maxFiles", "maxExports"];
const BASELINE_PATH = "scripts/budget-baseline.json";
const GIT_TIMEOUT_MS = 15000;
const GIT_MAX_BUFFER = 1024 * 1024;
const TIGHT_RATIO = 0.05;
const TIGHT_MIN_LINES = 80;
const TIGHT_FILE_ROOM = 1;
const TIGHT_EXPORT_ROOM = 2;

function walk(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function rel(root, file) {
  return relative(root, file).replace(/\\/g, "/");
}

function countLines(text) {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

function countBindingNames(name) {
  if (!name) return 0;
  if (name.kind === SyntaxKind.Identifier) return 1;
  if (name.kind === SyntaxKind.ObjectBindingPattern || name.kind === SyntaxKind.ArrayBindingPattern) {
    let total = 0;
    for (const element of name.elements ?? []) {
      if (element.kind === SyntaxKind.BindingElement) total += countBindingNames(element.name);
    }
    return total;
  }
  return 1;
}

function countVariableExports(statement) {
  const declarations = statement.declarationList?.declarations ?? [];
  let total = 0;
  for (const declaration of declarations) total += countBindingNames(declaration.name);
  return total;
}

function countExportDeclaration(node) {
  const clause = node.exportClause;
  if (!clause) return 1;
  if (clause.kind !== SyntaxKind.NamedExports) return 1;
  // Re-export declarations (`export { a, b } from "x"`) count once as a single
  // re-export item so barrel files do not double-charge the source package's
  // budget; local `export { a, b }` lists count every specifier.
  if (node.moduleSpecifier) return 1;
  return clause.elements ? clause.elements.length : 0;
}

function hasExportModifier(node) {
  const modifiers = node.modifiers;
  if (!modifiers) return false;
  return modifiers.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword);
}

function countExportedStatement(statement) {
  if (statement.kind === SyntaxKind.ExportDeclaration) return countExportDeclaration(statement);
  if (statement.kind === SyntaxKind.ExportAssignment) return 1;
  if (!hasExportModifier(statement)) return 0;
  if (statement.kind === SyntaxKind.VariableStatement) return countVariableExports(statement);
  return 1;
}

function countSourceFile(sourceFile) {
  let total = 0;
  for (const statement of sourceFile.statements ?? []) total += countExportedStatement(statement);
  return total;
}

/**
 * Count exported items in an `index.ts` source text using the TypeScript AST.
 * Each exported declaration counts once (variable declarations per binding),
 * local `export { a, b }` lists count every specifier, re-export declarations
 * count once, and `export *` / `export default` / `export =` count once.
 */
export function countExports(text, parser) {
  const own = !parser;
  const api = parser ?? new API();
  let retained;
  try {
    retained = api.createSourceFile("index.ts", text);
    return countSourceFile(retained.sourceFile);
  } finally {
    if (retained && typeof retained.dispose === "function") retained.dispose();
    if (own) api.close();
  }
}

function defaultBudget(packageDir) {
  return BASE_PACKAGES.has(packageDir) ? BASE_BUDGET : OTHER_BUDGET;
}

function readManifest(root, file, violations) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    violations.push(`${rel(root, file)}:1 manifest.json 解析失败: ${error.message}`);
    return null;
  }
}

function validOverride(root, override, file, violations) {
  if (override === undefined) return null;
  if (Object.prototype.toString.call(override) !== "[object Object]") {
    violations.push(`${rel(root, file)}:1 manifest budget 必须为对象`);
    return null;
  }
  return override;
}

function applyOverride(budget, override, packageDir, violations) {
  const defaults = defaultBudget(packageDir);
  for (const key of BUDGET_KEYS) {
    const value = override[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value)) {
      violations.push(`packages/${packageDir}: manifest budget.${key} 必须为正整数`);
      continue;
    }
    if (value < 1) {
      violations.push(`packages/${packageDir}: manifest budget.${key} 必须为正整数`);
      continue;
    }
    if (value > defaults[key]) {
      violations.push(`packages/${packageDir}: manifest budget 超默认上限 ${key} ${value} > ${defaults[key]}`);
      continue;
    }
    budget[key] = value;
  }
}

function loadBudget(root, packageDir, defaults, violations) {
  const budget = { ...defaults };
  const file = join(root, "packages", packageDir, "manifest.json");
  const data = readManifest(root, file, violations);
  if (!data) return budget;
  const override = validOverride(root, data.budget, file, violations);
  if (override) applyOverride(budget, override, packageDir, violations);
  return budget;
}

function listPackageDirs(root) {
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return [];
  return readdirSync(packagesDir)
    .filter((name) => statSync(join(packagesDir, name)).isDirectory())
    .sort();
}

function isPlainObject(value) {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function validateBaselineKey(packageDir, key, value, context) {
  const { violations, prefix } = context;
  if (!BUDGET_KEYS.includes(key)) {
    violations.push(`scripts/budget-baseline.json:1 ${prefix}${packageDir} 未知预算键 ${key}`);
    return false;
  }
  if (!Number.isInteger(value) || value < 1) {
    violations.push(`scripts/budget-baseline.json:1 ${prefix}${packageDir}.${key} 必须为正整数`);
    return false;
  }
  return true;
}

function parseBaselineEntry(packageDir, entry, violations, prefix = "") {
  if (!isPlainObject(entry)) {
    violations.push(`scripts/budget-baseline.json:1 ${prefix}${packageDir} 预算基线必须为对象`);
    return {};
  }
  const defaults = defaultBudget(packageDir);
  const context = { violations, prefix };
  const clean = {};
  for (const [key, value] of Object.entries(entry)) {
    if (!validateBaselineKey(packageDir, key, value, context)) continue;
    if (value > defaults[key]) {
      violations.push(`scripts/budget-baseline.json:1 ${prefix}${packageDir}.${key} ${value} > 默认上限 ${defaults[key]}`);
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function parseBaselineValue(parsed, prefix, violations) {
  if (!isPlainObject(parsed)) {
    violations.push(`scripts/budget-baseline.json:1 ${prefix}必须为对象`);
    return {};
  }
  const baseline = {};
  for (const [packageDir, entry] of Object.entries(parsed)) {
    baseline[packageDir] = parseBaselineEntry(packageDir, entry, violations, prefix);
  }
  return baseline;
}

function readBudgetBaseline(root, violations) {
  const file = join(root, "scripts", "budget-baseline.json");
  if (!existsSync(file)) {
    violations.push("scripts/budget-baseline.json:1 缺少预算冻结基线文件（manifest budget 只可收紧，禁止删除基线绕过）");
    return { baseline: {}, raw: {}, ok: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    violations.push(`scripts/budget-baseline.json:1 预算基线解析失败: ${error.message}`);
    return { baseline: {}, raw: {}, ok: false };
  }
  if (!isPlainObject(parsed)) {
    violations.push("scripts/budget-baseline.json:1 预算基线必须为对象");
    return { baseline: {}, raw: {}, ok: false };
  }
  return { baseline: parseBaselineValue(parsed, "", violations), raw: parsed, ok: true };
}

function runGit(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function tryGit(root, args) {
  try {
    return runGit(root, args).trim();
  } catch {
    return null;
  }
}

function firstLine(text) {
  return String(text ?? "").split(/\r?\n/)[0].trim();
}

function gitErrorMessage(error) {
  if (error && error.stderr) return firstLine(error.stderr);
  if (error && error.code === "ETIMEDOUT") return "git 超时";
  if (error && error.message) return firstLine(error.message);
  return "未知错误";
}

function resolveGitRef(root, candidate, allowFetch) {
  if (tryGit(root, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`])) return candidate;
  if (!allowFetch) return null;
  const remoteRef = candidate.startsWith("origin/") ? candidate.slice("origin/".length) : candidate;
  try {
    runGit(root, ["fetch", "--no-tags", "--depth=1", "origin", remoteRef]);
  } catch {
    return null;
  }
  if (tryGit(root, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"])) return "FETCH_HEAD";
  return null;
}

function failBase(violations, message) {
  violations.push(`scripts/budget-baseline.json:1 预算基线校验失败：${message}`);
  return null;
}

function trimmedString(source, key) {
  return typeof source[key] === "string" ? source[key].trim() : "";
}

function resolveExplicitRef(root, explicit, violations) {
  const ref = resolveGitRef(root, explicit, false);
  return ref ? { ref, label: explicit } : failBase(violations, `受保护基线引用 ${explicit} 不存在`);
}

function resolveShaRef(root, sha, violations) {
  const ref = resolveGitRef(root, sha, true);
  return ref ? { ref, label: sha } : failBase(violations, `受保护基线提交 ${sha} 不可用（已尝试本地与远端获取）`);
}

function resolveBranchRef(root, branch, violations) {
  for (const candidate of [`origin/${branch}`, branch]) {
    const ref = resolveGitRef(root, candidate, false);
    if (ref) return { ref, label: branch };
  }
  const fetched = resolveGitRef(root, branch, true);
  if (fetched) return { ref: fetched, label: branch };
  return failBase(violations, `受保护基线分支 ${branch} 不可用（已尝试本地与远端获取）`);
}

function isCiEnvironment(env) {
  return env.CI === "true" || env.CI === "1" || env.GITHUB_ACTIONS === "true";
}

function fetchCiDefaultRef(root, env) {
  if (!isCiEnvironment(env)) return null;
  const fetched = resolveGitRef(root, "main", true);
  return fetched ? { ref: fetched, label: "origin/main" } : null;
}

function resolveDefaultBaseRef(root, env, violations) {
  for (const candidate of ["origin/main", "main"]) {
    const ref = resolveGitRef(root, candidate, false);
    if (ref) return { ref, label: candidate };
  }
  const fetched = fetchCiDefaultRef(root, env);
  if (fetched) return fetched;
  return failBase(violations, "无法解析受保护基线引用（已尝试 origin/main、main）");
}

function resolveBaseRef(root, options, env, violations) {
  if (!tryGit(root, ["rev-parse", "--is-inside-work-tree"])) {
    return failBase(violations, "无法读取受保护基线（不是 git 仓库或 git 不可用）");
  }
  const explicit = trimmedString(options, "baseRef");
  if (explicit) return resolveExplicitRef(root, explicit, violations);
  const baseSha = trimmedString(env, "GITHUB_BASE_SHA");
  if (baseSha) return resolveShaRef(root, baseSha, violations);
  const baseBranch = trimmedString(env, "GITHUB_BASE_REF");
  if (baseBranch) return resolveBranchRef(root, baseBranch, violations);
  return resolveDefaultBaseRef(root, env, violations);
}

function parseBaseText(text, label, violations) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    violations.push(`scripts/budget-baseline.json:1 受保护基线（${label}）解析失败: ${error.message}`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    violations.push(`scripts/budget-baseline.json:1 受保护基线（${label}）必须为对象`);
    return null;
  }
  return parseBaselineValue(parsed, `受保护基线（${label}）`, violations);
}

function readBaseBaselineFromGit(root, options, violations) {
  const env = options.env ?? process.env;
  const resolved = resolveBaseRef(root, options, env, violations);
  if (!resolved) return null;
  let text;
  try {
    text = runGit(root, ["show", `${resolved.ref}:${BASELINE_PATH}`]);
  } catch (error) {
    violations.push(`scripts/budget-baseline.json:1 受保护基线（${resolved.label}）读取失败: ${gitErrorMessage(error)}`);
    return null;
  }
  return parseBaseText(text, resolved.label, violations);
}

function loadInjectedBaseline(value, violations) {
  const label = "注入";
  if (!isPlainObject(value)) {
    violations.push(`scripts/budget-baseline.json:1 受保护基线（${label}）必须为对象`);
    return null;
  }
  return parseBaselineValue(value, `受保护基线（${label}）`, violations);
}

function readLoaderText(options, root, violations) {
  const label = options.baseRef || "注入";
  let text;
  try {
    text = options.loadBaseBaseline({ root, baseRef: options.baseRef });
  } catch (error) {
    const message = error && error.message ? firstLine(error.message) : "未知错误";
    violations.push(`scripts/budget-baseline.json:1 受保护基线（${label}）读取失败: ${message}`);
    return null;
  }
  if (typeof text !== "string") {
    violations.push(`scripts/budget-baseline.json:1 受保护基线（${label}）读取失败: 加载器未返回文本`);
    return null;
  }
  return { text, label };
}

function loadLoaderBaseline(root, options, violations) {
  const loaded = readLoaderText(options, root, violations);
  if (!loaded) return null;
  return parseBaseText(loaded.text, loaded.label, violations);
}

function loadBaseBaseline(root, options, violations) {
  if (options.baseBaseline !== undefined) return loadInjectedBaseline(options.baseBaseline, violations);
  if (typeof options.loadBaseBaseline === "function") return loadLoaderBaseline(root, options, violations);
  return readBaseBaselineFromGit(root, options, violations);
}

function compareBaseDimension(packageDir, key, currentEntry, context) {
  const { baseLimit, violations } = context;
  if (!Object.prototype.hasOwnProperty.call(currentEntry, key)) {
    violations.push(`scripts/budget-baseline.json:1 冻结基线 ${packageDir} 缺少既有维度 ${key}（禁止删除既有预算维度）`);
    return;
  }
  const value = currentEntry[key];
  if (Number.isInteger(value) && value > baseLimit) {
    violations.push(`scripts/budget-baseline.json:1 冻结基线 ${packageDir}.${key} 由 ${baseLimit} 放宽为 ${value}（预算基线只可收紧）`);
  }
}

function compareBaseEntry(packageDir, baseEntry, currentEntry, violations) {
  if (currentEntry === undefined) {
    violations.push(`scripts/budget-baseline.json:1 冻结基线缺少既有包条目 ${packageDir}（禁止删除基线条目）`);
    return;
  }
  if (!isPlainObject(currentEntry)) return;
  for (const key of BUDGET_KEYS) {
    if (baseEntry[key] === undefined) continue;
    compareBaseDimension(packageDir, key, currentEntry, { baseLimit: baseEntry[key], violations });
  }
}

function checkNewBaselineEntries(currentRaw, baseBaseline, packageDirs, violations) {
  const existing = new Set(packageDirs);
  for (const packageDir of Object.keys(currentRaw)) {
    if (Object.prototype.hasOwnProperty.call(baseBaseline, packageDir)) continue;
    if (!existing.has(packageDir)) {
      violations.push(`scripts/budget-baseline.json:1 冻结基线条目 ${packageDir} 对应包不存在（新增基线仅可登记既有包）`);
    }
  }
}

function compareBaselines(currentRaw, baseBaseline, packageDirs, violations) {
  for (const [packageDir, baseEntry] of Object.entries(baseBaseline)) {
    compareBaseEntry(packageDir, baseEntry, currentRaw[packageDir], violations);
  }
  checkNewBaselineEntries(currentRaw, baseBaseline, packageDirs, violations);
}

function enforceBudgetBaseline(input) {
  const { root, packageDir, budget, baseline, violations } = input;
  const frozen = baseline[packageDir];
  if (!frozen) return;
  for (const key of BUDGET_KEYS) {
    if (frozen[key] === undefined) continue;
    if (budget[key] > frozen[key]) {
      violations.push(`packages/${packageDir}: manifest budget ${key} ${budget[key]} > 冻结基线 ${frozen[key]}（manifest budget 只可收紧）`);
    }
  }
}

function measurePackage(input) {
  const { root, packageDir, violations, api, baseline } = input;
  const srcDir = join(root, "packages", packageDir, "src");
  if (!existsSync(srcDir)) return null;
  const files = walk(srcDir, (full) => full.endsWith(".ts"));
  const srcLines = files.reduce((sum, file) => sum + countLines(readFileSync(file, "utf8")), 0);
  const indexFile = join(srcDir, "index.ts");
  const exportsCount = existsSync(indexFile) ? countExports(readFileSync(indexFile, "utf8"), api) : 0;
  const budget = loadBudget(root, packageDir, defaultBudget(packageDir), violations);
  enforceBudgetBaseline({ root, packageDir, budget, baseline, violations });
  return { packageDir, srcLines, files: files.length, exports: exportsCount, budget };
}

function pushBudgetViolations(detail, violations) {
  const { packageDir, srcLines, files, exports: exportsCount, budget } = detail;
  if (srcLines > budget.maxSrcLines) {
    violations.push(`packages/${packageDir}: srcLines ${srcLines} > budget ${budget.maxSrcLines}`);
  }
  if (files > budget.maxFiles) {
    violations.push(`packages/${packageDir}: files ${files} > budget ${budget.maxFiles}`);
  }
  if (exportsCount > budget.maxExports) {
    violations.push(`packages/${packageDir}: exports ${exportsCount} > budget ${budget.maxExports}`);
  }
}

function checkPackage(input) {
  const detail = measurePackage(input);
  if (!detail) return null;
  pushBudgetViolations(detail, input.violations);
  return detail;
}

function evaluate(options = {}) {
  const root = options.root ? resolve(options.root) : defaultRoot;
  const violations = [];
  const details = [];
  const api = new API();
  try {
    const packageDirs = listPackageDirs(root);
    const baseBaseline = loadBaseBaseline(root, options, violations);
    const current = readBudgetBaseline(root, violations);
    if (baseBaseline !== null && current.ok) {
      compareBaselines(current.raw, baseBaseline, packageDirs, violations);
    }
    for (const packageDir of packageDirs) {
      const detail = checkPackage({ root, packageDir, violations, api, baseline: current.baseline });
      if (detail) details.push(detail);
    }
  } finally {
    api.close();
  }
  return { result: { name: "module-size", ok: violations.length === 0, violations }, details };
}

function formatSigned(value) {
  return value >= 0 ? `+${value}` : `${value}`;
}

function tightLineLimit(maxSrcLines) {
  return Math.max(TIGHT_MIN_LINES, Math.ceil(maxSrcLines * TIGHT_RATIO));
}

function toReportRow(detail) {
  const { packageDir, srcLines, files, exports: exportsCount, budget } = detail;
  const lineRoom = budget.maxSrcLines - srcLines;
  const fileRoom = budget.maxFiles - files;
  const exportRoom = budget.maxExports - exportsCount;
  const tight =
    lineRoom <= tightLineLimit(budget.maxSrcLines) ||
    fileRoom <= TIGHT_FILE_ROOM ||
    exportRoom <= TIGHT_EXPORT_ROOM;
  return {
    packageDir,
    srcLines,
    maxSrcLines: budget.maxSrcLines,
    lineRoom,
    files,
    maxFiles: budget.maxFiles,
    fileRoom,
    exports: exportsCount,
    maxExports: budget.maxExports,
    exportRoom,
    tight,
  };
}

function compareReportRows(a, b) {
  if (a.lineRoom !== b.lineRoom) return a.lineRoom - b.lineRoom;
  if (a.packageDir < b.packageDir) return -1;
  if (a.packageDir > b.packageDir) return 1;
  return 0;
}

function formatReportRow(row) {
  const tag = row.tight ? "[TIGHT]" : "       ";
  return (
    `  ${tag} ${row.packageDir.padEnd(30)} src ${String(row.srcLines).padStart(4)}/${row.maxSrcLines}(${formatSigned(row.lineRoom)})` +
    `  files ${row.files}/${row.maxFiles}(${formatSigned(row.fileRoom)})` +
    `  exports ${row.exports}/${row.maxExports}(${formatSigned(row.exportRoom)})`
  );
}

const REPORT_HEADER =
  "模块预算报表（src 余量升序；[TIGHT]=行余量<=5%(至少80行) 或 文件余量<=1 或 导出余量<=2）：";

function formatReportRows(details) {
  return [REPORT_HEADER, ...details.map(toReportRow).sort(compareReportRows).map(formatReportRow)];
}

export function run(options = {}) {
  return evaluate(options).result;
}

export function runReport(options = {}) {
  const { result, details } = evaluate(options);
  return { result, report: formatReportRows(details) };
}

export function formatCliOutput(input) {
  const { result, reportLines = [], json = false } = input;
  if (json) return `${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`;
  const head = result.ok ? ["check:module-size ok"] : result.violations;
  return `${[...head, ...reportLines].join("\n")}\n`;
}

function main() {
  const { result, details } = evaluate();
  const json = process.argv.includes("--json");
  const report = process.argv.includes("--report");
  const reportLines = report && !json ? formatReportRows(details) : [];
  process.stdout.write(formatCliOutput({ result, reportLines, json }));
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
