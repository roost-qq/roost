// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const scenarioScript = join(here, "..", "dist", "scenario.js");
const cliScript = join(here, "..", "dist", "cli.js");

function runScenarioCli(args, cwd = root) {
  return spawnSync(process.execPath, [scenarioScript, ...args], { encoding: "utf8", cwd });
}

function runRoost(args, cwd = root) {
  return spawnSync(process.execPath, [cliScript, ...args], { encoding: "utf8", cwd });
}

test("roost test:scenario --json runs the example scenario and exits 0", () => {
  const res = runRoost(["test:scenario", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.total, 1);
  assert.equal(out.scenarios[0].id, "SC-ADAPTER-QQ-001");
  assert.equal(out.scenarios[0].ok, true);
  assert.deepEqual(out.scenarios[0].diff, []);
});

test("standalone scenario entry supports --json and --filter", () => {
  const res = runScenarioCli(["--json", "--filter", "SC-ADAPTER-QQ-001"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.passed, 1);
  assert.equal(out.scenarios.length, 1);

  const none = runScenarioCli(["--json", "--filter", "NO-SUCH-ID"]);
  assert.equal(none.status, 0);
  const empty = JSON.parse(none.stdout);
  assert.equal(empty.total, 0);
});

test("failing scenario in a temp directory exits 1 and reports structured diff", () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-scenario-"));
  try {
    writeFileSync(
      join(dir, "fail.scenario.yaml"),
      [
        "id: SC-FAIL-CLI-001",
        "module: adapter-qq-official",
        "given:",
        "  appId: test-app",
        "  modules:",
        "    - echo",
        "when:",
        "  - event: message",
        "    type: c2c",
        "    id: m1",
        '    content: "hello"',
        "    sender: u1",
        "    channel: g1",
        "expect:",
        "  replies:",
        "    - segments:",
        "        - type: text",
        '          text: "expected-other"',
        "      channel: g1",
        "",
      ].join("\n"),
      "utf8",
    );
    const res = runScenarioCli(["--dir", dir, "--json"]);
    assert.equal(res.status, 1);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.scenarios[0].id, "SC-FAIL-CLI-001");
    assert.equal(out.scenarios[0].ok, false);
    assert.ok(
      out.scenarios[0].diff.some(
        (entry) => entry.kind === "changed" && entry.path === "replies[0].segments[0].text",
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("roost help lists the test:scenario subcommand", () => {
  const res = runRoost(["help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /test:scenario\s+Run scenario tests/);
});
