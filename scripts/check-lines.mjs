#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MAX_LINES = 800;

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

function collectFiles() {
  const files = [];
  const packagesDir = join(root, "packages");
  const packageDirs = readdirSync(packagesDir)
    .filter((name) => statSync(join(packagesDir, name)).isDirectory())
    .sort();
  for (const packageDir of packageDirs) {
    files.push(...walk(join(packagesDir, packageDir, "src"), (full) => full.endsWith(".ts")));
    files.push(...walk(join(packagesDir, packageDir, "test"), (full) => full.endsWith(".mjs")));
  }
  const scriptsDir = join(root, "scripts");
  if (existsSync(scriptsDir)) {
    for (const name of readdirSync(scriptsDir).sort()) {
      if (name.endsWith(".mjs")) files.push(join(scriptsDir, name));
    }
  }
  return files;
}

function checkFile(file, violations) {
  const lines = countLines(readFileSync(file, "utf8"));
  if (lines > MAX_LINES) {
    violations.push(`${rel(file)}:${MAX_LINES + 1} 文件行数 ${lines} 超过上限 ${MAX_LINES}`);
  }
}

export function run() {
  const violations = [];
  for (const file of collectFiles()) checkFile(file, violations);
  return { name: "lines", ok: violations.length === 0, violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:lines ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
