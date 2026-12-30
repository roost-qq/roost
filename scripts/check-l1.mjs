#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const COMMENT_OR_STRING = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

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

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function findLine(text, needle) {
  const index = text.indexOf(needle);
  return index === -1 ? 1 : lineAt(text, index);
}

function stripComments(source) {
  return source.replace(COMMENT_OR_STRING, (token) =>
    token.startsWith("/") ? token.replace(/[^\n]/g, " ") : token,
  );
}

const SPECIFIER_PATTERNS = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

function collectSpecifiers(text) {
  const code = stripComments(text);
  const found = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of code.matchAll(pattern)) {
      found.push({ specifier: match[1], index: match.index });
    }
  }
  return found;
}

function isNodeAllowed(packageDir, specifier) {
  if (packageDir === "host-node" || packageDir === "cli") return true;
  if (packageDir === "depot") return specifier === "node:crypto";
  return false;
}

function checkSpecifier(packageDir, specifier) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return null;
  if (specifier.startsWith("@roost/")) return null;
  if (specifier.startsWith("node:")) {
    return isNodeAllowed(packageDir, specifier)
      ? null
      : `node 内置模块 "${specifier}" 不在包 ${packageDir} 的 L1 白名单内`;
  }
  return `禁止第三方依赖导入 "${specifier}"`;
}

function checkDependencies(packageDir, violations) {
  const file = join(root, "packages", packageDir, "package.json");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    violations.push(`${rel(file)}:1 package.json 解析失败: ${error.message}`);
    return;
  }
  const deps = pkg.dependencies ?? {};
  if (typeof deps !== "object" || Array.isArray(deps)) {
    violations.push(`${rel(file)}:1 dependencies 必须为对象`);
    return;
  }
  for (const [name, value] of Object.entries(deps)) {
    if (value === "workspace:*") continue;
    const line = findLine(text, `"${name}"`);
    violations.push(`${rel(file)}:${line} dependencies.${name} 必须为 workspace:*（当前 ${JSON.stringify(value)}）`);
  }
}

function checkSourceFile(packageDir, file, violations) {
  const text = readFileSync(file, "utf8");
  const path = rel(file);
  for (const { specifier, index } of collectSpecifiers(text)) {
    const reason = checkSpecifier(packageDir, specifier);
    if (reason) violations.push(`${path}:${lineAt(text, index)} ${reason}`);
  }
}

function listPackageDirs() {
  const packagesDir = join(root, "packages");
  return readdirSync(packagesDir)
    .filter((name) => statSync(join(packagesDir, name)).isDirectory())
    .sort();
}

export function run() {
  const violations = [];
  for (const packageDir of listPackageDirs()) {
    checkDependencies(packageDir, violations);
    const srcDir = join(root, "packages", packageDir, "src");
    for (const file of walk(srcDir, (full) => full.endsWith(".ts"))) {
      checkSourceFile(packageDir, file, violations);
    }
  }
  return { name: "l1", ok: violations.length === 0, violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:l1 ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
