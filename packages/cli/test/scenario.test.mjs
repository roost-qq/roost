// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runScenarioCli } from "../src/scenario.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;
const scenarioScript = join(here, "..", "src", "scenario.ts");
const cliScript = join(here, "..", "src", "cli.ts");
const scenariosDir = join(root, "scenarios");

function runScript(script, args, cwd = root) {
  return spawnSync(process.execPath, ["--import", loader, script, ...args], { encoding: "utf8", cwd });
}

function runScenarioScript(args, cwd = root) {
  return runScript(scenarioScript, args, cwd);
}

function runRoost(args, cwd = root) {
  return runScript(cliScript, args, cwd);
}

function captureIO() {
  const out = [];
  const err = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    err.push(String(chunk));
    return true;
  };
  return {
    out,
    err,
    restore() {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    },
  };
}

function scenarioYaml(input) {
  const lines = [
    `id: ${input.id}`,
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
  ];
  if (input.silent) {
    lines.push("  silent: true");
  } else {
    lines.push(
      "  replies:",
      "    - segments:",
      "        - type: text",
      `          text: "${input.expectedText}"`,
      "      channel: g1",
    );
  }
  return `${lines.join("\n")}\n`;
}

test("roost test:scenario --json runs the example scenario and exits 0", () => {
  const res = runRoost(["test:scenario", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.total, 13);
  assert.equal(out.passed, 13);
  const example = out.scenarios.find((entry) => entry.id === "SC-ADAPTER-QQ-001");
  assert.ok(example);
  assert.equal(example.ok, true);
  assert.deepEqual(example.diff, []);
});

test("standalone scenario entry supports --json and --filter", () => {
  const res = runScenarioScript(["--json", "--filter", "SC-ADAPTER-QQ-001"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.passed, 1);
  assert.equal(out.scenarios.length, 1);

  const none = runScenarioScript(["--json", "--filter", "NO-SUCH-ID"]);
  assert.equal(none.status, 0);
  const empty = JSON.parse(none.stdout);
  assert.equal(empty.total, 0);
});

test("failing scenario in a temp directory exits 1 and reports structured diff", () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-scenario-"));
  try {
    writeFileSync(
      join(dir, "fail.scenario.yaml"),
      scenarioYaml({ id: "SC-FAIL-CLI-001", expectedText: "expected-other" }),
      "utf8",
    );
    const res = runScenarioScript(["--dir", dir, "--json"]);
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

test("runScenarioCli writes JSON report and passes the example scenario", async () => {
  const io = captureIO();
  try {
    const code = await runScenarioCli({ dir: scenariosDir, cwd: root, json: true });
    assert.equal(code, 0);
    const out = JSON.parse(io.out.join(""));
    assert.equal(out.ok, true);
    assert.equal(out.total, 13);
    assert.equal(out.passed, 13);
    assert.ok(out.scenarios.some((entry) => entry.id === "SC-ADAPTER-QQ-001"));
    for (const id of ["SC-AGENT-001", "SC-AGENT-002", "SC-AGENT-003", "SC-AGENT-004", "SC-AGENT-005"]) {
      assert.ok(out.scenarios.some((entry) => entry.id === id && entry.ok), `scenario ${id} should run and pass`);
    }
  } finally {
    io.restore();
  }
});

test("runScenarioCli text output reports pass/fail lines and diff details", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-scenario-text-"));
  try {
    writeFileSync(
      join(dir, "changed.scenario.yaml"),
      scenarioYaml({ id: "SC-TEXT-CHANGED", expectedText: "other" }),
      "utf8",
    );
    writeFileSync(
      join(dir, "extra.scenario.yaml"),
      scenarioYaml({ id: "SC-TEXT-EXTRA", silent: true }),
      "utf8",
    );
    const io = captureIO();
    try {
      const code = await runScenarioCli({ dir, cwd: root });
      assert.equal(code, 1);
      const text = io.out.join("");
      assert.match(text, /FAIL SC-TEXT-CHANGED/);
      assert.match(text, /changed \(expected/);
      assert.match(text, /FAIL SC-TEXT-EXTRA/);
      assert.match(text, /extra \(actual/);
      assert.match(text, /0\/2 scenarios passed/);
    } finally {
      io.restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runScenarioCli filters scenarios and handles an unreadable directory", async () => {
  const io = captureIO();
  try {
    const filtered = await runScenarioCli({ dir: scenariosDir, cwd: root, filter: "NO-SUCH-ID" });
    assert.equal(filtered, 0);
    assert.match(io.out.join(""), /0\/0 scenarios passed/);

    const missing = await runScenarioCli({ dir: join(root, "no-such-dir"), cwd: root, json: true });
    assert.equal(missing, 2);
    const err = JSON.parse(io.err.join(""));
    assert.equal(err.ok, false);
    assert.equal(err.error.code, "ROOST-E-CLI-003");
  } finally {
    io.restore();
  }
});

test("runScenarioCli reports invalid YAML with a readable error code", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-scenario-bad-"));
  try {
    writeFileSync(join(dir, "bad.scenario.yaml"), 'id: "unterminated\n', "utf8");
    const io = captureIO();
    try {
      const code = await runScenarioCli({ dir, cwd: root, json: true });
      assert.equal(code, 1);
      const err = JSON.parse(io.err.join(""));
      assert.equal(err.error.code, "ROOST-E-CLI-004");
    } finally {
      io.restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
