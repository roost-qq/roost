#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run as runL1 } from "./check-l1.mjs";
import { run as runSpdx } from "./check-spdx.mjs";
import { run as runLines } from "./check-lines.mjs";
import { run as runModuleSize } from "./check-module-size.mjs";
import { run as runDocs } from "./check-docs.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function runGenerated(name, script) {
  const res = spawnSync(process.execPath, [join(root, "scripts", script), "--check"], { encoding: "utf8" });
  if (res.status === 0) return { name, ok: true, violations: [] };
  const message = (res.stderr || res.stdout || `${script} --check failed`).trim().split(/\r?\n/)[0];
  return { name, ok: false, violations: [`${script}:1 ${message}`] };
}

function collect() {
  const checks = [
    runL1(),
    runSpdx(),
    runLines(),
    runModuleSize(),
    runDocs(),
    runGenerated("codemap", "gen-codemap.mjs"),
    runGenerated("docs-index", "gen-docs-index.mjs"),
  ];
  return { ok: checks.every((check) => check.ok), checks };
}

function main() {
  const report = collect();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const check of report.checks) {
      process.stdout.write(`${check.ok ? "PASS" : "FAIL"} ${check.name}\n`);
      for (const violation of check.violations) process.stdout.write(`  ${violation}\n`);
    }
    const failed = report.checks.filter((check) => !check.ok).length;
    process.stdout.write(report.ok ? "check:gates OK\n" : `check:gates FAILED (${failed}/${report.checks.length})\n`);
  }
  process.exit(report.ok ? 0 : 1);
}

main();
