// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.ts");
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;
const root = join(here, "..", "..", "..");

function run(args, cwd = here) {
  return spawnSync(process.execPath, ["--import", loader, cli, ...args], { encoding: "utf8", cwd });
}

test("roost version --json prints name and version", () => {
  const res = run(["version", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.name, "@roost/cli");
  assert.equal(out.version, "0.1.0");
});

test("roost doctor --json reports runtime environment", () => {
  const res = run(["doctor", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.node, process.version);
  assert.equal(typeof out.platform.os, "string");
});

test("roost module list --json reports an empty module list", () => {
  const res = run(["module", "list", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.deepEqual(out.modules, []);
});

test("unknown command exits with code 2 and structured error", () => {
  const res = run(["nope", "--json"]);
  assert.equal(res.status, 2);
  const out = JSON.parse(res.stderr);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "ROOST-E-CLI-001");
});

test("roost serve rejects an invalid --port with ROOST-E-CLI-003 exit 2", () => {
  const res = run(["serve", "--port", "not-a-port", "--json"]);
  assert.equal(res.status, 2);
  const out = JSON.parse(res.stderr);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "ROOST-E-CLI-003");
  assert.match(out.error.message, /--port/);

  const overflow = run(["serve", "--port", "70000"]);
  assert.equal(overflow.status, 2);
  assert.match(overflow.stderr, /--port/);
});

test("roost sandbox rejects an invalid --port and unknown options exit 2", () => {
  const res = run(["sandbox", "--port", "-1", "--json"]);
  assert.equal(res.status, 2);
  const out = JSON.parse(res.stderr);
  assert.equal(out.error.code, "ROOST-E-CLI-003");

  const unknown = run(["serve", "--host", "0.0.0.0"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /invalid arguments|--host|unknown/i);
});

test("roost help lists serve and sandbox commands", () => {
  const res = run(["help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /serve/);
  assert.match(res.stdout, /sandbox/);
});

test("roost sandbox --scenario runs agent-command scenarios via the shared registry and exits 0", () => {
  const res = run(["sandbox", "--scenario", "SC-AGENT-001", "--headless", "--json"], root);
  assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const events = res.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const scenario = events.find((event) => event.event === "scenario");
  assert.ok(scenario, "a scenario event must be emitted");
  assert.equal(scenario.ok, true);
  assert.equal(scenario.result.id, "SC-AGENT-001");
  assert.equal(scenario.result.ok, true);
  assert.deepEqual(scenario.result.diff, []);
}, 120_000);

test("roost sandbox --scenario still runs echo (adapter) scenarios via the shared registry", () => {
  const res = run(["sandbox", "--scenario", "SC-ADAPTER-QQ-001", "--headless", "--json"], root);
  assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const events = res.stdout.trim().split("\n").map((line) => JSON.parse(line));
  const scenario = events.find((event) => event.event === "scenario");
  assert.ok(scenario);
  assert.equal(scenario.result.ok, true);
}, 120_000);

test("roost sandbox --scenario exits non-zero for unknown scenarios and unknown modules", () => {
  const unknownScenario = run(["sandbox", "--scenario", "SC-DOES-NOT-EXIST", "--headless", "--json"], root);
  assert.equal(unknownScenario.status, 1, "an unknown scenario id must exit non-zero");
  const events = unknownScenario.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events[0].ok, false);
  assert.equal(events[0].error.code, "ROOST-E-SANDBOX-001");

  const dir = mkdtempSync(join(tmpdir(), "roost-cli-sandbox-"));
  try {
    mkdirSync(join(dir, "scenarios"));
    writeFileSync(join(dir, "scenarios", "unknown-module.scenario.yaml"), [
      "# SPDX-License-Identifier: MPL-2.0",
      "id: SC-CLI-UNKNOWN-MODULE-001",
      "title: 未知模块场景",
      "given:",
      "  appId: test-app",
      "  modules:",
      "    - unknown-thing",
      "when:",
      "  - event: message",
      "    type: c2c",
      "    id: m1",
      '    content: "hello"',
      "    sender: u1",
      "    channel: g1",
      "expect:",
      "  silent: true",
      "",
    ].join("\n"), "utf8");
    const unknownModule = run(["sandbox", "--scenario", "SC-CLI-UNKNOWN-MODULE-001", "--headless", "--json"], dir);
    assert.equal(unknownModule.status, 1, "an unknown scenario module must exit non-zero");
    const moduleEvents = unknownModule.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(moduleEvents[0].ok, false);
    assert.match(moduleEvents[0].error.message, /unknown module/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
}, 180_000);
