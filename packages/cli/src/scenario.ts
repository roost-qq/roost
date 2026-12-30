#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * `roost test:scenario` — reads scenario files and runs them through @roost/test-kit.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  parseScenarioYaml,
  runScenario,
  type ScenarioDiffEntry,
  type ScenarioDocument,
} from "@roost/test-kit";
import { createEchoModule } from "./echo.js";

export interface ScenarioCliOptions {
  dir?: string;
  filter?: string;
  json?: boolean;
  cwd?: string;
}

interface ScenarioReportEntry {
  id: string;
  ok: boolean;
  diff: ScenarioDiffEntry[];
}

interface CollectedReports {
  reports: ScenarioReportEntry[];
  hasErrors: boolean;
}

function isYamlName(name: string): boolean {
  if (name.endsWith(".yaml")) return true;
  return name.endsWith(".yml");
}

function collectYamlFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      files.push(...collectYamlFiles(full));
      continue;
    }
    if (isYamlName(name)) files.push(full);
  }
  return files;
}

function formatValue(value: unknown): string {
  return value === undefined ? "<none>" : JSON.stringify(value);
}

function formatDiff(entry: ScenarioDiffEntry): string {
  if (entry.kind === "missing") return `${entry.path}: missing (expected ${formatValue(entry.expected)})`;
  if (entry.kind === "extra") return `${entry.path}: extra (actual ${formatValue(entry.actual)})`;
  return `${entry.path}: changed (expected ${formatValue(entry.expected)}, actual ${formatValue(entry.actual)})`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function writeError(json: boolean, code: string, message: string): void {
  process.stderr.write(
    json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`,
  );
}

async function runFile(input: {
  file: string;
  display: string;
  filter: string | undefined;
}): Promise<ScenarioReportEntry | undefined> {
  const scenario: ScenarioDocument = parseScenarioYaml(readFileSync(input.file, "utf8"), input.display);
  if (input.filter) {
    if (!String(scenario.id ?? "").includes(input.filter)) return undefined;
  }
  const result = await runScenario(scenario, { modules: { echo: createEchoModule } });
  return { id: result.id, ok: result.ok, diff: result.diff };
}

async function collectReports(input: {
  files: string[];
  cwd: string;
  filter: string | undefined;
  json: boolean;
}): Promise<CollectedReports> {
  const reports: ScenarioReportEntry[] = [];
  let hasErrors = false;
  for (const file of input.files) {
    const display = relative(input.cwd, file).replace(/\\/g, "/");
    try {
      const report = await runFile({ file, display, filter: input.filter });
      if (report) reports.push(report);
    } catch (error) {
      hasErrors = true;
      writeError(input.json, "ROOST-E-CLI-004", errorMessage(error));
    }
  }
  return { reports, hasErrors };
}

function allPassed(input: { hasErrors: boolean; passed: number; total: number }): boolean {
  if (input.hasErrors) return false;
  return input.passed === input.total;
}

function writeJsonOutput(input: { ok: boolean; reports: ScenarioReportEntry[]; passed: number }): void {
  process.stdout.write(
    `${JSON.stringify(
      { ok: input.ok, total: input.reports.length, passed: input.passed, scenarios: input.reports },
      null,
      2,
    )}\n`,
  );
}

function writeTextOutput(input: { reports: ScenarioReportEntry[]; passed: number }): void {
  for (const report of input.reports) {
    process.stdout.write(`${report.ok ? "PASS" : "FAIL"} ${report.id}\n`);
    for (const entry of report.diff) process.stdout.write(`  ${formatDiff(entry)}\n`);
  }
  process.stdout.write(`${input.passed}/${input.reports.length} scenarios passed\n`);
}

export async function runScenarioCli(options: ScenarioCliOptions = {}): Promise<number> {
  const json = options.json === true;
  const cwd = options.cwd ?? process.cwd();
  const dir = resolve(cwd, options.dir ?? "scenarios");
  let files: string[];
  try {
    files = collectYamlFiles(dir);
  } catch (error) {
    writeError(json, "ROOST-E-CLI-003", `cannot read scenario directory ${dir}: ${errorMessage(error)}`);
    return 2;
  }
  const collected = await collectReports({ files, cwd, filter: options.filter, json });
  const passed = collected.reports.filter((report) => report.ok).length;
  const ok = allPassed({ hasErrors: collected.hasErrors, passed, total: collected.reports.length });
  if (json) writeJsonOutput({ ok, reports: collected.reports, passed });
  else writeTextOutput({ reports: collected.reports, passed });
  return ok ? 0 : 1;
}

function parseCliArgs(argv: string[]): ScenarioCliOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: "string" },
      filter: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  return { dir: values.dir, filter: values.filter, json: values.json === true };
}

async function main(): Promise<void> {
  let options: ScenarioCliOptions;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 2;
    return;
  }
  try {
    process.exitCode = await runScenarioCli(options);
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 2;
  }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) void main();
