#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
/**
 * `roost pack` — list and inspect feature pack manifests (`pack.json`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkPackModules,
  validatePack,
  type AvailableModule,
  type PackManifest,
  type PackValidationResult,
} from "@roost/pack";

export interface PackCliOptions {
  dir?: string;
  json?: boolean;
  cwd?: string;
}

export interface PackCliRequest extends PackCliOptions {
  sub?: string;
  arg?: string;
}

interface PackContext {
  dir: string;
  cwd: string;
  json: boolean;
}

interface PackEntry {
  dirName: string;
  raw: unknown;
  id: string;
  version: string;
  title: string;
  validation: PackValidationResult;
}

interface PackListEntry {
  id: string;
  version: string;
  title: string;
  ok: boolean;
  errors: string[];
}

interface PackInspectReport {
  ok: boolean;
  id: string;
  pack: unknown;
  validation: PackValidationResult;
  modules: PackValidationResult;
}

interface ErrorOutput {
  json: boolean;
  code: string;
  message: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeError(input: ErrorOutput): void {
  const { json, code, message } = input;
  process.stderr.write(
    json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`,
  );
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(input: { raw: unknown; field: string }): string {
  if (!isPlainObject(input.raw)) return "";
  const value = input.raw[input.field];
  return typeof value === "string" ? value : "";
}

function parsePackFile(input: { dirName: string; file: string }): PackEntry {
  let raw: unknown;
  let parseErrors: string[] = [];
  try {
    raw = JSON.parse(readFileSync(input.file, "utf8"));
  } catch (error) {
    raw = undefined;
    parseErrors = [`cannot parse pack.json: ${errorMessage(error)}`];
  }
  const validation = parseErrors.length > 0 ? { ok: false, errors: parseErrors } : validatePack(raw);
  return {
    dirName: input.dirName,
    raw,
    id: stringField({ raw, field: "id" }),
    version: stringField({ raw, field: "version" }),
    title: stringField({ raw, field: "title" }),
    validation,
  };
}

function collectPacks(context: { dir: string }): PackEntry[] {
  const entries: PackEntry[] = [];
  for (const name of readdirSync(context.dir).sort()) {
    const packDir = join(context.dir, name);
    if (!statSync(packDir).isDirectory()) continue;
    const file = join(packDir, "pack.json");
    if (!existsSync(file)) continue;
    entries.push(parsePackFile({ dirName: name, file }));
  }
  return entries;
}

function toListEntry(entry: PackEntry): PackListEntry {
  return {
    id: entry.id,
    version: entry.version,
    title: entry.title,
    ok: entry.validation.ok,
    errors: entry.validation.errors,
  };
}

function writeListText(packs: PackListEntry[]): void {
  for (const pack of packs) {
    const label = pack.ok ? "OK" : "FAIL";
    const suffix = [pack.id, pack.version, pack.title].filter(Boolean).join(" ");
    process.stdout.write(`${label} ${suffix}\n`);
    for (const error of pack.errors) process.stdout.write(`  ${error}\n`);
  }
  process.stdout.write(`${packs.filter((pack) => pack.ok).length}/${packs.length} packs valid\n`);
}

function readPacks(context: PackContext): PackEntry[] | null {
  try {
    return collectPacks(context);
  } catch (error) {
    writeError({
      json: context.json,
      code: "ROOST-E-CLI-006",
      message: `cannot read pack directory ${context.dir}: ${errorMessage(error)}`,
    });
    return null;
  }
}

function runPackList(context: PackContext): number {
  const entries = readPacks(context);
  if (!entries) return 2;
  const packs = entries.map(toListEntry);
  const ok = packs.every((pack) => pack.ok);
  if (context.json) writeJson({ ok, packs });
  else writeListText(packs);
  return ok ? 0 : 1;
}

function readAvailableModules(context: { cwd: string }): AvailableModule[] {
  const packagesDir = join(context.cwd, "packages");
  if (!existsSync(packagesDir)) return [];
  const available: AvailableModule[] = [];
  for (const name of readdirSync(packagesDir).sort()) {
    const file = join(packagesDir, name, "package.json");
    if (!existsSync(file)) continue;
    try {
      const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; version?: unknown };
      if (typeof pkg.name !== "string" || typeof pkg.version !== "string") continue;
      const moduleName = pkg.name.startsWith("@roost/") ? pkg.name.slice("@roost/".length) : pkg.name;
      available.push({ name: moduleName, version: pkg.version });
    } catch {
      continue;
    }
  }
  return available;
}

function inspectPack(entry: PackEntry, available: AvailableModule[]): PackInspectReport {
  const modules = entry.validation.ok
    ? checkPackModules(entry.raw as PackManifest, available)
    : { ok: false, errors: ["pack manifest is invalid; module check skipped"] };
  return {
    ok: entry.validation.ok && modules.ok,
    id: entry.id,
    pack: entry.raw,
    validation: entry.validation,
    modules,
  };
}

function runPackInspect(input: { context: PackContext; id: string }): number {
  const { context, id } = input;
  const entries = readPacks(context);
  if (!entries) return 2;
  const entry = entries.find((item) => item.id === id);
  if (!entry) {
    writeError({ json: context.json, code: "ROOST-E-CLI-005", message: `pack "${id}" not found in ${context.dir}` });
    return 1;
  }
  const report = inspectPack(entry, readAvailableModules(context));
  if (context.json) writeJson(report);
  else process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

export function runPackCli(request: PackCliRequest): number {
  const cwd = request.cwd ?? process.cwd();
  const context: PackContext = {
    dir: resolve(cwd, request.dir ?? "packs"),
    cwd,
    json: request.json === true,
  };
  if (request.sub === "list") return runPackList(context);
  if (request.sub === "inspect") {
    if (!request.arg) {
      writeError({ json: context.json, code: "ROOST-E-CLI-005", message: "roost pack inspect requires a pack id" });
      return 1;
    }
    return runPackInspect({ context, id: request.arg });
  }
  return -1;
}
