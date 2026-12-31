#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { run as runL1 } from "./check-l1.mjs";
import { run as runSpdx } from "./check-spdx.mjs";
import { run as runLines } from "./check-lines.mjs";
import { run as runModuleSize } from "./check-module-size.mjs";
import { run as runDocs } from "./check-docs.mjs";
import { run as runCoverageSource } from "./check-coverage-source.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function runGenerated(name, script) {
  const res = spawnSync(process.execPath, [join(root, "scripts", script), "--check"], { encoding: "utf8" });
  if (res.status === 0) return { name, ok: true, violations: [] };
  const message = (res.stderr || res.stdout || `${script} --check failed`).trim().split(/\r?\n/)[0];
  return { name, ok: false, violations: [`${script}:1 ${message}`] };
}

async function runTestsAudit() {
  const auditFile = join(root, "packages", "ui-cli", "dist", "audit.js");
  if (!existsSync(auditFile)) {
    return {
      name: "tests-audit",
      ok: false,
      violations: ["packages/ui-cli/dist/audit.js 不存在，请先 pnpm build"],
    };
  }
  try {
    const mod = await import(pathToFileURL(auditFile).href);
    const report = mod.runAudit({ cwd: root });
    const violations = [];
    for (const check of report.checks) {
      if (check.ok) continue;
      for (const violation of check.violations) violations.push(`[${check.name}] ${violation}`);
    }
    return { name: "tests-audit", ok: report.ok, violations };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name: "tests-audit", ok: false, violations: [`packages/ui-cli/dist/audit.js 运行失败: ${message}`] };
  }
}

async function collect() {
  const checks = [
    runL1(),
    runSpdx(),
    runLines(),
    runModuleSize(),
    runDocs(),
    runGenerated("codemap", "gen-codemap.mjs"),
    runGenerated("docs-index", "gen-docs-index.mjs"),
    await runTestsAudit(),
    runCoverageSource(),
  ];
  return { ok: checks.every((check) => check.ok), checks };
}

async function main() {
  const report = await collect();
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

void main();
