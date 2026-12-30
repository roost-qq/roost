#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createNodeHost } from "@roost/host-node";
import { runPackCli } from "./pack.js";

interface CliInfo {
  name: string;
  version: string;
}

interface CliOptions {
  json: boolean;
  dir?: string;
  filter?: string;
}

const HELP_LINES = [
  "roost — modular, multi-platform bot runtime",
  "",
  "Usage: roost <command> [options]",
  "",
  "Commands:",
  "  version            Print version (--json for machine-readable output)",
  "  doctor             Check runtime environment (--json)",
  "  echo               Start QQ official echo bot (env: ROOST_QQ_APP_ID, ROOST_QQ_CLIENT_SECRET)",
  "  module list        List installed modules (--json)",
  "  pack list          List feature packs (--dir <dir>, --json)",
  "  pack inspect <id>  Inspect a feature pack and check module refs (--dir <dir>, --json)",
  "  test:scenario      Run scenario tests (--dir <dir>, --filter <id>, --json)",
  "  help               Show this help",
];

function readInfo(): CliInfo {
  const url = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(url, "utf8")) as { name?: string; version?: string };
  return { name: pkg.name ?? "roost", version: pkg.version ?? "0.0.0" };
}

function print(value: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else if (typeof value === "string") {
    process.stdout.write(`${value}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}

async function runEcho(json: boolean): Promise<void> {
  const appId = process.env.ROOST_QQ_APP_ID?.trim() ?? "";
  const clientSecret = process.env.ROOST_QQ_CLIENT_SECRET?.trim() ?? "";
  if (!appId || !clientSecret) {
    const message = "ROOST_QQ_APP_ID and ROOST_QQ_CLIENT_SECRET are required";
    process.stderr.write(
      json ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-002", message } })}\n` : `${message}\n`,
    );
    process.exitCode = 2;
    return;
  }
  const { startEcho } = await import("./echo.js");
  const logger = (line: string) => (json ? process.stderr : process.stdout).write(`${line}\n`);
  const echo = await startEcho({ appId, clientSecret, logger });
  if (json) process.stdout.write(`${JSON.stringify({ ok: true, event: "listening", appId })}\n`);
  const shutdown = () => {
    void echo.dispose().then(
      () => process.exit(0),
      () => process.exit(0),
    );
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await new Promise<void>(() => {});
}

function runDoctor(info: CliInfo, json: boolean): number {
  const host = createNodeHost();
  const report = {
    ok: true,
    name: info.name,
    version: info.version,
    node: process.version,
    platform: host.platform,
    dataDir: host.dataDir,
  };
  print(
    json ? report : `roost ${info.version} · node ${process.version} · ${host.platform.os}/${host.platform.arch} · data ${host.dataDir}`,
    json,
  );
  return 0;
}

function runModuleList(json: boolean): number {
  const result = { ok: true, modules: [] as unknown[] };
  print(json ? result : "no modules installed", json);
  return 0;
}

async function runTestScenario(options: CliOptions): Promise<void> {
  const { runScenarioCli } = await import("./scenario.js");
  process.exitCode = await runScenarioCli({ dir: options.dir, filter: options.filter, json: options.json });
}

function printVersion(info: CliInfo, json: boolean): number {
  print(json ? { name: info.name, version: info.version } : `${info.name} ${info.version}`, json);
  return 0;
}

function printHelp(): number {
  print(HELP_LINES.join("\n"), false);
  return 0;
}

function isVersionRequest(values: { version?: boolean }, command: string | undefined): boolean {
  if (values.version === true) return true;
  return command === "version";
}

function isHelpRequest(values: { help?: boolean }, command: string | undefined): boolean {
  if (values.help === true) return true;
  if (command === undefined) return true;
  return command === "help";
}

function unknownCommand(command: string | undefined, sub: string | undefined, json: boolean): number {
  const message = `unknown command: ${[command, sub].filter(Boolean).join(" ")}`;
  process.stderr.write(json ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-001", message } })}\n` : `${message}\n`);
  return 2;
}

function dispatchModule(sub: string | undefined, options: CliOptions): number | Promise<void> {
  if (sub === "list") return runModuleList(options.json);
  return unknownCommand("module", sub, options.json);
}

function dispatchPack(sub: string | undefined, arg: string | undefined, options: CliOptions): number {
  if (sub !== "list" && sub !== "inspect") return unknownCommand("pack", sub, options.json);
  return runPackCli({ sub, arg, dir: options.dir, json: options.json });
}

function dispatch(
  command: string | undefined,
  rest: { sub?: string; arg?: string },
  info: CliInfo,
  options: CliOptions,
): number | Promise<void> {
  const { sub, arg } = rest;
  if (command === "doctor") return runDoctor(info, options.json);
  if (command === "echo") return runEcho(options.json);
  if (command === "module") return dispatchModule(sub, options);
  if (command === "pack") return dispatchPack(sub, arg, options);
  if (command === "test:scenario") return runTestScenario(options);
  return unknownCommand(command, sub, options.json);
}

function main(): number | Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
      dir: { type: "string" },
      filter: { type: "string" },
    },
  });
  const info = readInfo();
  const json = values.json === true;
  const [command, sub, arg] = positionals;
  if (isVersionRequest(values, command)) return printVersion(info, json);
  if (isHelpRequest(values, command)) return printHelp();
  return dispatch(command, { sub, arg }, info, { json, dir: values.dir, filter: values.filter });
}

const result = main();
if (typeof result === "number") {
  process.exitCode = result;
} else {
  void result.catch((error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 2;
  });
}
