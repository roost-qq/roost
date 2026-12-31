#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createNodeHost } from "@roost/host-node";
import { runAuditCli, renderHelpLines, runChatCommand, runRunCommand, runServeCommand, runSandboxCommand } from "@roost/ui-cli";
import { runDepsCli, runModulePinCli } from "./deps.js";
import { runPackCli } from "./pack.js";
interface CliInfo {
  name: string;
  version: string;
}
interface CliOptions {
  json: boolean;
  dir?: string;
  filter?: string;
  dryRun?: boolean;
  force?: boolean;
  retentionDays?: number;
  tests?: boolean;
  port?: string;
  headless?: boolean;
  scenario?: string;
  dataDir?: string;
}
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
type EchoStarter = (options: { appId: string; clientSecret: string; logger: (line: string) => void }) => Promise<{ dispose: () => Promise<void> }>;
interface RunEchoOverrides { start?: EchoStarter; wait?: boolean; }
function readEchoEnv(): { appId: string; clientSecret: string } | undefined {
  const appId = process.env.ROOST_QQ_APP_ID?.trim() ?? "";
  const clientSecret = process.env.ROOST_QQ_CLIENT_SECRET?.trim() ?? "";
  return appId && clientSecret ? { appId, clientSecret } : undefined;
}
function writeEchoError(json: boolean, code: string, message: string, exitCode: number): void {
  const payload = json ? JSON.stringify({ ok: false, error: { code, message } }) : message;
  process.stderr.write(`${payload}\n`);
  process.exitCode = exitCode;
}
async function resolveEchoStart(override: EchoStarter | undefined): Promise<EchoStarter> {
  if (override) return override;
  return (await import("./echo.js")).startEcho;
}
async function waitForEchoShutdown(echo: { dispose: () => Promise<void> }): Promise<void> {
  const shutdown = () => { void echo.dispose().then(() => process.exit(0), () => process.exit(0)); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await new Promise<void>(() => {});
}
export async function runEcho(json: boolean, overrides: RunEchoOverrides = {}): Promise<void> {
  const env = readEchoEnv();
  if (!env) { writeEchoError(json, "ROOST-E-CLI-002", "ROOST_QQ_APP_ID and ROOST_QQ_CLIENT_SECRET are required", 2); return; }
  const logger = (line: string) => (json ? process.stderr : process.stdout).write(`${line}\n`);
  let echo: { dispose: () => Promise<void> };
  try {
    const start = await resolveEchoStart(overrides.start);
    echo = await start({ appId: env.appId, clientSecret: env.clientSecret, logger });
  } catch (error) {
    writeEchoError(json, "ROOST-E-CLI-009", error instanceof Error ? error.message : String(error), 1);
    return;
  }
  if (json) process.stdout.write(`${JSON.stringify({ ok: true, event: "listening", appId: env.appId })}\n`);
  if (overrides.wait === false) { await echo.dispose().catch(() => {}); return; }
  await waitForEchoShutdown(echo);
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
async function runConversationCommand(command: "run" | "chat", sub: string | undefined, options: CliOptions): Promise<void> {
  if (sub !== undefined) {
    const message = `roost ${command} does not accept positional arguments: ${sub}`;
    const payload = options.json ? JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-003", message } }) : message;
    process.stderr.write(`${payload}\n`);
    process.exitCode = 2;
    return;
  }
  const code = command === "run" ? await runRunCommand({ json: options.json }) : await runChatCommand({ json: options.json });
  process.exitCode = code;
}

function isValidPort(port: number): boolean {
  if (!Number.isSafeInteger(port)) return false;
  if (port < 0) return false;
  return port <= 65535;
}

function writeUsageError(message: string, json: boolean): void {
  process.stderr.write(json ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-003", message } })}\n` : `${message}\n`);
}

function parsePort(raw: string | undefined): number | undefined | "invalid" {
  if (raw === undefined) return undefined;
  const port = Number(raw);
  if (!isValidPort(port)) return "invalid";
  return port;
}

async function dispatchServe(options: CliOptions): Promise<void> {
  const port = parsePort(options.port);
  if (port === "invalid") {
    writeUsageError("roost serve: --port must be an integer between 0 and 65535", options.json);
    process.exitCode = 2;
    return;
  }
  process.exitCode = await runServeCommand({ json: options.json, port });
}

async function dispatchSandbox(options: CliOptions): Promise<void> {
  const port = parsePort(options.port);
  if (port === "invalid") {
    writeUsageError("roost sandbox: --port must be an integer between 0 and 65535", options.json);
    process.exitCode = 2;
    return;
  }
  // Single shared scenario module registry (`test:scenario` uses the same):
  // the sandbox must run the same scenario surface, never a drifting subset.
  const { SCENARIO_MODULES } = await import("./scenario.js");
  process.exitCode = await runSandboxCommand({
    json: options.json,
    port,
    headless: options.headless === true,
    scenario: options.scenario,
    dataDir: options.dataDir,
    scenarioModules: SCENARIO_MODULES,
  });
}
function printVersion(info: CliInfo, json: boolean): number {
  print(json ? { name: info.name, version: info.version } : `${info.name} ${info.version}`, json);
  return 0;
}
function printHelp(): number {
  print(renderHelpLines().join("\n"), false);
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
function dispatchModule(sub: string | undefined, arg: string | undefined, options: CliOptions): number | Promise<void> {
  if (sub === "list") return runModuleList(options.json);
  if (sub === "pin" || sub === "unpin") {
    return runModulePinCli({ action: sub, name: arg, json: options.json });
  }
  return unknownCommand("module", sub, options.json);
}
function dispatchDeps(sub: string | undefined, arg: string | undefined, options: CliOptions): number {
  return runDepsCli({
    sub,
    arg,
    json: options.json,
    dryRun: options.dryRun,
    force: options.force,
    retentionDays: options.retentionDays,
  });
}
function dispatchPack(sub: string | undefined, arg: string | undefined, options: CliOptions): number {
  if (sub !== "list" && sub !== "inspect") return unknownCommand("pack", sub, options.json);
  return runPackCli({ sub, arg, dir: options.dir, json: options.json });
}
function dispatchAudit(sub: string | undefined, options: CliOptions): number {
  if (sub !== undefined) {
    const message = `roost audit does not accept positional arguments: ${sub}`;
    process.stderr.write(
      options.json ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-003", message } })}\n` : `${message}\n`,
    );
    return 2;
  }
  return runAuditCli({ tests: options.tests, dir: options.dir, json: options.json });
}
function dispatchGroupCommand(
  command: string | undefined,
  rest: { sub?: string; arg?: string },
  options: CliOptions,
): number | Promise<void> | undefined {
  if (command === "module") return dispatchModule(rest.sub, rest.arg, options);
  if (command === "deps") return dispatchDeps(rest.sub, rest.arg, options);
  if (command === "pack") return dispatchPack(rest.sub, rest.arg, options);
  if (command === "audit") return dispatchAudit(rest.sub, options);
  if (command === "serve") return dispatchServe(options);
  if (command === "sandbox") return dispatchSandbox(options);
  return undefined;
}
function dispatch(
  command: string | undefined,
  rest: { sub?: string; arg?: string },
  info: CliInfo,
  options: CliOptions,
): number | Promise<void> {
  const grouped = dispatchGroupCommand(command, rest, options);
  if (grouped !== undefined) return grouped;
  if (command === "doctor") return runDoctor(info, options.json);
  if (command === "echo") return runEcho(options.json);
  if (command === "test:scenario") return runTestScenario(options);
  if (command === "run" || command === "chat") return runConversationCommand(command, rest.sub, options);
  return unknownCommand(command, rest.sub, options.json);
}
function parseCliArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
      dir: { type: "string" },
      filter: { type: "string" },
      tests: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "retention-days": { type: "string" },
      port: { type: "string" },
      headless: { type: "boolean", default: false },
      scenario: { type: "string" },
      "data-dir": { type: "string" },
    },
  });
}
export function runCli(argv: string[]): number | Promise<void> {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    const message = `invalid arguments: ${error instanceof Error ? error.message : String(error)}`;
    const wantsJson = argv.includes("--json");
    process.stderr.write(
      wantsJson ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-003", message } })}\n` : `${message}\n`,
    );
    return 2;
  }
  const { values, positionals } = parsed;
  const info = readInfo();
  const json = values.json === true;
  const [command, sub, arg] = positionals;
  if (isVersionRequest(values, command)) return printVersion(info, json);
  if (isHelpRequest(values, command)) return printHelp();
  const retentionRaw = values["retention-days"];
  const options: CliOptions = {
    json,
    dir: values.dir,
    filter: values.filter,
    dryRun: values["dry-run"] === true,
    force: values.force === true,
    retentionDays: retentionRaw === undefined ? undefined : Number(retentionRaw),
    tests: values.tests === true,
    port: values.port,
    headless: values.headless === true,
    scenario: values.scenario,
    dataDir: values["data-dir"],
  };
  return dispatch(command, { sub, arg }, info, options);
}
const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (entry === import.meta.url) {
  const result = runCli(process.argv.slice(2));
  if (typeof result === "number") {
    process.exitCode = result;
  } else {
    void result.catch((error) => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 2;
    });
  }
}
