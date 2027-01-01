#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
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

function validateBaselineKey(packageDir, key, value, violations) {
  if (!BUDGET_KEYS.includes(key)) {
    violations.push(`scripts/budget-baseline.json:1 ${packageDir} 未知预算键 ${key}`);
    return false;
  }
  if (!Number.isInteger(value) || value < 1) {
    violations.push(`scripts/budget-baseline.json:1 ${packageDir}.${key} 必须为正整数`);
    return false;
  }
  return true;
}

function parseBaselineEntry(packageDir, entry, violations) {
  if (Object.prototype.toString.call(entry) !== "[object Object]") {
    violations.push(`scripts/budget-baseline.json:1 ${packageDir} 预算基线必须为对象`);
    return {};
  }
  const defaults = defaultBudget(packageDir);
  const clean = {};
  for (const [key, value] of Object.entries(entry)) {
    if (!validateBaselineKey(packageDir, key, value, violations)) continue;
    if (value > defaults[key]) {
      violations.push(`scripts/budget-baseline.json:1 ${packageDir}.${key} ${value} > 默认上限 ${defaults[key]}`);
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function readBudgetBaseline(root, violations) {
  const file = join(root, "scripts", "budget-baseline.json");
  if (!existsSync(file)) {
    violations.push("scripts/budget-baseline.json:1 缺少预算冻结基线文件（manifest budget 只可收紧，禁止删除基线绕过）");
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    violations.push(`scripts/budget-baseline.json:1 预算基线解析失败: ${error.message}`);
    return {};
  }
  if (Object.prototype.toString.call(parsed) !== "[object Object]") {
    violations.push("scripts/budget-baseline.json:1 预算基线必须为对象");
    return {};
  }
  const baseline = {};
  for (const [packageDir, entry] of Object.entries(parsed)) {
    baseline[packageDir] = parseBaselineEntry(packageDir, entry, violations);
  }
  return baseline;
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

function checkPackage(input) {
  const { root, packageDir, violations, api, baseline } = input;
  const srcDir = join(root, "packages", packageDir, "src");
  if (!existsSync(srcDir)) return;
  const files = walk(srcDir, (full) => full.endsWith(".ts"));
  const srcLines = files.reduce((sum, file) => sum + countLines(readFileSync(file, "utf8")), 0);
  const indexFile = join(srcDir, "index.ts");
  const exportsCount = existsSync(indexFile) ? countExports(readFileSync(indexFile, "utf8"), api) : 0;
  const budget = loadBudget(root, packageDir, defaultBudget(packageDir), violations);
  enforceBudgetBaseline({ root, packageDir, budget, baseline, violations });
  if (srcLines > budget.maxSrcLines) {
    violations.push(`packages/${packageDir}: srcLines ${srcLines} > budget ${budget.maxSrcLines}`);
  }
  if (files.length > budget.maxFiles) {
    violations.push(`packages/${packageDir}: files ${files.length} > budget ${budget.maxFiles}`);
  }
  if (exportsCount > budget.maxExports) {
    violations.push(`packages/${packageDir}: exports ${exportsCount} > budget ${budget.maxExports}`);
  }
}

export function run(options = {}) {
  const root = options.root ? resolve(options.root) : defaultRoot;
  const violations = [];
  const api = new API();
  try {
    const baseline = readBudgetBaseline(root, violations);
    for (const packageDir of listPackageDirs(root)) {
      checkPackage({ root, packageDir, violations, api, baseline });
    }
  } finally {
    api.close();
  }
  return { name: "module-size", ok: violations.length === 0, violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:module-size ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
