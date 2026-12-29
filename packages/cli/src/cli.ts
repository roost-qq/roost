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

function main(): number {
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
        "  module list        List installed modules (--json)",
        "  help               Show this help",
      ].join("\n"),
      false,
    );
    return 0;
  }
  if (command === "doctor") {
    const host = createNodeHost();
    const report = {
      ok: true,
      name: info.name,
      version: info.version,
      node: process.version,
      platform: host.platform,
      dataDir: host.dataDir,
    };
    print(json ? report : `roost ${info.version} · node ${process.version} · ${host.platform.os}/${host.platform.arch} · data ${host.dataDir}`, json);
    return 0;
  }
  if (command === "module" && sub === "list") {
    const result = { ok: true, modules: [] as unknown[] };
    print(json ? result : "no modules installed", json);
    return 0;
  }
  const message = `unknown command: ${[command, sub].filter(Boolean).join(" ")}`;
  process.stderr.write(json ? `${JSON.stringify({ ok: false, error: { code: "ROOST-E-CLI-001", message } })}\n` : `${message}\n`);
  return 2;
}

process.exitCode = main();
