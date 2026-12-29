#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createNodeHost } from "@roost/host-node";

interface CliInfo {
  name: string;
  version: string;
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

function main(): number | Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const info = readInfo();
  const json = values.json === true;
  const [command, sub] = positionals;

  if (values.version === true || command === "version") {
    print(json ? { name: info.name, version: info.version } : `${info.name} ${info.version}`, json);
    return 0;
  }
  if (values.help === true || command === undefined || command === "help") {
    print(
      [
        "roost — modular, multi-platform bot runtime",
        "",
        "Usage: roost <command> [options]",
        "",
        "Commands:",
        "  version            Print version (--json for machine-readable output)",
        "  doctor             Check runtime environment (--json)",
        "  echo               Start QQ official echo bot (env: ROOST_QQ_APP_ID, ROOST_QQ_CLIENT_SECRET)",
        "  module list        List installed modules (--json)",
        "  help               Show this help",
      ].join("\n"),
      false,
    );
    return 0;
  }
  if (command === "doctor") return runDoctor(info, json);
  if (command === "echo") return runEcho(json);
  if (command === "module" && sub === "list") return runModuleList(json);
  const message = `unknown command: ${[command, sub].filter(Boolean).join(" ")}`;
  process.stderr.write(json ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-001", message } })}\n` : `${message}\n`);
  return 2;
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
