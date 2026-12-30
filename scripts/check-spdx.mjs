#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MARKER = "// SPDX-License-Identifier: MPL-2.0";
const LICENSE_ID = "MPL-2.0";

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

function lineOf(text, pattern) {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => pattern.test(line));
  return index === -1 ? 1 : index + 1;
}

function checkHeader(file, violations) {
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const hasShebang = lines[0]?.startsWith("#!");
  const ok = hasShebang
    ? (lines[1] ?? "").includes(MARKER)
    : (lines[0] ?? "").includes(MARKER) || (lines[1] ?? "").includes(MARKER);
  if (!ok) violations.push(`${rel(file)}:1 缺少 SPDX 头 ${MARKER}`);
}

function checkJsonLicense(file, violations) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    violations.push(`${rel(file)}:1 JSON 解析失败: ${error.message}`);
    return;
  }
  if (data.license !== LICENSE_ID) {
    const line = lineOf(text, /"license"\s*:/);
    violations.push(`${rel(file)}:${line} license 必须为 "${LICENSE_ID}"（当前 ${JSON.stringify(data.license)}）`);
  }
}

function checkPackageHeaders(packageDir, violations) {
  for (const file of walk(join(root, "packages", packageDir, "src"), (full) => full.endsWith(".ts"))) {
    checkHeader(file, violations);
  }
  for (const file of walk(join(root, "packages", packageDir, "test"), (full) => full.endsWith(".mjs"))) {
    checkHeader(file, violations);
  }
}

function checkPackageMetadata(packageDir, violations) {
  checkJsonLicense(join(root, "packages", packageDir, "package.json"), violations);
  checkJsonLicense(join(root, "packages", packageDir, "manifest.json"), violations);
}

function checkPackages(violations) {
  const packagesDir = join(root, "packages");
  const packageDirs = readdirSync(packagesDir)
    .filter((name) => statSync(join(packagesDir, name)).isDirectory())
    .sort();
  for (const packageDir of packageDirs) {
    checkPackageHeaders(packageDir, violations);
    checkPackageMetadata(packageDir, violations);
  }
}

function checkScripts(violations) {
  const scriptsDir = join(root, "scripts");
  if (!existsSync(scriptsDir)) return;
  for (const name of readdirSync(scriptsDir).sort()) {
    if (name.endsWith(".mjs")) checkHeader(join(scriptsDir, name), violations);
  }
}

function checkRootLicense(violations) {
  const licenseFile = join(root, "LICENSE");
  if (!existsSync(licenseFile)) {
    violations.push("LICENSE:1 缺少根 LICENSE 文件");
    return;
  }
  const firstLine = readFileSync(licenseFile, "utf8").split("\n")[0] ?? "";
  if (!firstLine.includes("Mozilla Public License Version 2.0")) {
    violations.push("LICENSE:1 首行必须包含 Mozilla Public License Version 2.0");
  }
}

export function run() {
  const violations = [];
  checkPackages(violations);
  checkScripts(violations);
  checkRootLicense(violations);
  return { name: "spdx", ok: violations.length === 0, violations };
}

function main() {
  const result = run();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, checks: [result] }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write("check:spdx ok\n");
  } else {
    for (const violation of result.violations) process.stdout.write(`${violation}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
