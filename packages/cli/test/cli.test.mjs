// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.ts");
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;

function run(args) {
  return spawnSync(process.execPath, ["--import", loader, cli, ...args], { encoding: "utf8" });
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
