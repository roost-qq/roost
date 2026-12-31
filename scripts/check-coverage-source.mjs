#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * R-005 gate: coverage must be accounted against TypeScript sources
 * (`packages/*\/src/**\/*.ts`) with no `dist/` entries.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INCLUDE_GLOB = "packages/*/src/**/*.ts";
const PATCH_MIN = 85;

function stripQuotes(input) {
  const trimmed = input.value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1);
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
  return trimmed;
}

function parseCodecovEntries(input) {
  const entries = [];
  const stack = [];
  const lines = input.text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    if (trimmed.startsWith("- ")) {
      const parent = stack.map((item) => item.key).join(".");
      entries.push({ path: `${parent}[]`, value: stripQuotes({ value: trimmed.slice(2) }), line: index + 1 });
      continue;
    }
    const match = /^([^:]+):(.*)$/.exec(trimmed);
    if (!match) continue;
    const key = (match[1] ?? "").trim();
    const rest = (match[2] ?? "").trim();
    const full = [...stack.map((item) => item.key), key].join(".");
    if (rest.length === 0) {
      stack.push({ indent, key });
      continue;
    }
    entries.push({ path: full, value: stripQuotes({ value: rest }), line: index + 1 });
  }
  return entries;
}

function collectIncludeGlobs(input) {
  const matches = input.script.matchAll(/--test-coverage-include=(?:"([^"]*)"|'([^']*)'|(\S+))/g);
  return [...matches].map((match) => match[1] ?? match[2] ?? match[3] ?? "");
}

function checkIncludeGlobs(input) {
  const includes = collectIncludeGlobs({ script: input.script });
  if (!includes.includes(INCLUDE_GLOB)) {
    input.violations.push(`package.json:1 test:coverage 必须包含 --test-coverage-include="${INCLUDE_GLOB}"`);
  }
  if (includes.some((value) => value.includes("dist"))) {
    input.violations.push("package.json:1 test:coverage 的 --test-coverage-include 不得包含 dist");
  }
}

function checkCoverageFlags(input) {
  if (!input.script.includes("--experimental-test-coverage")) {
    input.violations.push("package.json:1 test:coverage 必须启用 --experimental-test-coverage");
  }
  if (!input.script.includes("--test-reporter=lcov")) {
    input.violations.push("package.json:1 test:coverage 必须输出 lcov 报告（--test-reporter=lcov）");
  }
}

function checkPackageScript(input) {
  const file = join(input.root, "package.json");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    input.violations.push("package.json:1 文件不存在");
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch (error) {
    input.violations.push(`package.json:1 JSON 解析失败: ${error.message}`);
    return;
  }
  const script = pkg?.scripts?.["test:coverage"];
  if (typeof script !== "string") {
    input.violations.push('package.json:1 缺少 scripts["test:coverage"]');
    return;
  }
  if (script.length === 0) {
    input.violations.push('package.json:1 缺少 scripts["test:coverage"]');
    return;
  }
  checkIncludeGlobs({ script, violations: input.violations });
  checkCoverageFlags({ script, violations: input.violations });
}

function checkPatchTarget(input) {
  const { rel, entries, violations } = input;
  const entry = entries.find((item) => item.path === "coverage.status.patch.default.target");
  if (!entry) {
    violations.push(`${rel}:1 缺少 coverage.status.patch.default.target（不得低于 ${PATCH_MIN}%）`);
    return;
  }
  const match = /^(\d+(?:\.\d+)?)%?$/.exec(entry.value);
  if (!match || Number(match[1]) < PATCH_MIN) {
    violations.push(`${rel}:${entry.line} coverage.status.patch.default.target 必须不低于 ${PATCH_MIN}%（当前 ${entry.value}）`);
  }
}

function checkIgnoreEntry(input) {
  const { rel, entry, violations } = input;
  if (/(^|\/)dist(\/|$)/.test(entry.value)) {
    violations.push(`${rel}:${entry.line} ignore 不得包含 dist 路径: ${entry.value}`);
  }
  if (/(^|\/)src(\/|$)/.test(entry.value) || entry.value.includes(".ts")) {
    violations.push(`${rel}:${entry.line} ignore 不得忽略 TS 源文件: ${entry.value}`);
  }
}

function checkIgnoreEntries(input) {
  for (const entry of input.entries) {
    if (entry.path !== "ignore[]") continue;
    checkIgnoreEntry({ rel: input.rel, entry, violations: input.violations });
  }
}

function isCoverageFilterPath(path) {
  if (!/(^|\.)(paths|include|exclude)\[\]$/.test(path)) return false;
  if (path.startsWith("coverage.")) return true;
  return path.startsWith("flags.");
}

function checkCoveragePathEntry(input) {
  const { rel, entry, violations } = input;
  if (/(^|\/)dist(\/|$)/.test(entry.value)) {
    violations.push(`${rel}:${entry.line} 覆盖率路径过滤不得指向 dist: ${entry.value}`);
  }
  if (entry.path.endsWith("exclude[]")) return;
  if (entry.value.includes("src")) return;
  violations.push(`${rel}:${entry.line} 覆盖率路径过滤必须指向 TS 源（src）: ${entry.value}`);
}

function checkCoveragePaths(input) {
  for (const entry of input.entries) {
    if (!isCoverageFilterPath(entry.path)) continue;
    checkCoveragePathEntry({ rel: input.rel, entry, violations: input.violations });
  }
}

function checkCodecov(input) {
  const rel = "codecov.yml";
  let text;
  try {
    text = readFileSync(join(input.root, rel), "utf8");
  } catch {
    input.violations.push(`${rel}:1 文件不存在`);
    return;
  }
  if (text.trim().length === 0) {
    input.violations.push(`${rel}:1 文件为空`);
    return;
  }
  const entries = parseCodecovEntries({ text });
  checkPatchTarget({ rel, entries, violations: input.violations });
  checkIgnoreEntries({ rel, entries, violations: input.violations });
  checkCoveragePaths({ rel, entries, violations: input.violations });
}

function isAbsoluteSf(raw) {
  if (raw.startsWith("/")) return true;
  if (raw.startsWith("\\\\")) return true;
  return /^[A-Za-z]:[\\/]/.test(raw);
}

function checkSfPath(input) {
  const raw = input.raw;
  if (raw.length === 0) return "SF 路径为空";
  if (isAbsoluteSf(raw)) return "SF 不得为绝对路径";
  const normalized = raw.replace(/\\/g, "/");
  if (normalized.split("/").includes("..")) return "SF 不得包含 ..";
  if (/(^|\/)dist(\/|$)/.test(normalized)) return "SF 不得包含 dist/";
  if (!/^packages\/[^/]+\/src\/.+\.ts$/.test(normalized)) return "SF 必须匹配 packages/<pkg>/src/**/*.ts";
  return null;
}

function checkLcov(input) {
  const file = join(input.root, "coverage", "lcov.info");
  if (!existsSync(file)) return;
  const rel = "coverage/lcov.info";
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  let sfCount = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line.startsWith("SF:")) continue;
    sfCount += 1;
    const raw = line.slice(3).trim();
    const reason = checkSfPath({ raw });
    if (reason) input.violations.push(`${rel}:${index + 1} ${reason}: ${raw}`);
  }
  if (sfCount === 0) input.violations.push(`${rel}:1 未找到 SF: 记录`);
}

export function run(options = {}) {
  const root = options.root ? resolve(options.root) : defaultRoot;
  const violations = [];
  checkPackageScript({ root, violations });
  checkCodecov({ root, violations });
  checkLcov({ root, violations });
  return { name: "coverage-source", ok: violations.length === 0, violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:coverage-source ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
