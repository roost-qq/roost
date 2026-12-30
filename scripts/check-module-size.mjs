#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BASE_PACKAGES = new Set(["kernel", "sdk", "depot", "host-node"]);
const BASE_BUDGET = { maxSrcLines: 1200, maxFiles: 12, maxExports: 30 };
const OTHER_BUDGET = { maxSrcLines: 2000, maxFiles: 12, maxExports: 30 };
const BUDGET_KEYS = ["maxSrcLines", "maxFiles", "maxExports"];
const COMMENT = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

function walk(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function rel(file) {
  return relative(root, file).replace(/\\/g, "/");
}

function countLines(text) {
  if (text.length === 0) return 0;
  const lines = text.split(/\r?\n/);
  return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

function countExports(text) {
  const code = text.replace(COMMENT, (token) => token.replace(/[^\n]/g, " "));
  return code.split(/\r?\n/).filter((line) => /^export /.test(line)).length;
}

function defaultBudget(packageDir) {
  return BASE_PACKAGES.has(packageDir) ? BASE_BUDGET : OTHER_BUDGET;
}

function readManifest(file, violations) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    violations.push(`${rel(file)}:1 manifest.json 解析失败: ${error.message}`);
    return null;
  }
}

function validOverride(override, file, violations) {
  if (override === undefined) return null;
  if (Object.prototype.toString.call(override) !== "[object Object]") {
    violations.push(`${rel(file)}:1 manifest budget 必须为对象`);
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

function loadBudget(packageDir, defaults, violations) {
  const budget = { ...defaults };
  const file = join(root, "packages", packageDir, "manifest.json");
  const data = readManifest(file, violations);
  if (!data) return budget;
  const override = validOverride(data.budget, file, violations);
  if (override) applyOverride(budget, override, packageDir, violations);
  return budget;
}

function listPackageDirs() {
  const packagesDir = join(root, "packages");
  return readdirSync(packagesDir)
    .filter((name) => statSync(join(packagesDir, name)).isDirectory())
    .sort();
}

function checkPackage(packageDir, violations) {
  const srcDir = join(root, "packages", packageDir, "src");
  if (!existsSync(srcDir)) return;
  const files = walk(srcDir, (full) => full.endsWith(".ts"));
  const srcLines = files.reduce((sum, file) => sum + countLines(readFileSync(file, "utf8")), 0);
  const indexFile = join(srcDir, "index.ts");
  const exportsCount = existsSync(indexFile) ? countExports(readFileSync(indexFile, "utf8")) : 0;
  const budget = loadBudget(packageDir, defaultBudget(packageDir), violations);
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

export function run() {
  const violations = [];
  for (const packageDir of listPackageDirs()) checkPackage(packageDir, violations);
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
