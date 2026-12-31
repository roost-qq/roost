// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runServeCommand, runSandboxCommand, createScenarioTools } from "../src/web-cli.ts";
import { createEchoModule } from "../../cli/src/echo.ts";

const AI_KEY = "sk-web-cli-fake-key-271828";

function aiEnv(dataDir) {
  return {
    ROOST_AI_BASE_URL: "https://mock-ai.test/v1",
    ROOST_AI_API_KEY: AI_KEY,
    ROOST_AI_MODEL: "mock-model",
    ROOST_DATA_DIR: dataDir,
  };
}

function capture() {
  const buckets = { out: "", err: "" };
  return {
    buckets,
    stdout: (text) => { buckets.out += text; },
    stderr: (text) => { buckets.err += text; },
  };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-web-cli-test-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
}

test("roost serve --json emits listening on an ephemeral port and cleans up on abort", async () => {
  await withTempDir(async (dataDir) => {
    const w = capture();
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 200);
    const code = await runServeCommand({
      json: true,
      port: 0,
      env: aiEnv(dataDir),
      signal: controller.signal,
      handleSignals: false,
      stdout: w.stdout,
      stderr: w.stderr,
    });
    clearTimeout(abortTimer);
    assert.equal(code, 0);
    const events = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, true);
    assert.equal(events[0].event, "listening");
    assert.equal(events[0].mode, "web");
    assert.match(events[0].url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(events[0].summary.model, "mock-model");
    assert.ok(!w.buckets.out.includes(AI_KEY), "listening output must not contain apiKey");
    assert.equal(w.buckets.err, "");
  });
});

test("roost serve reports missing AI configuration as structured error exit 1 without listening", async () => {
  const w = capture();
  const code = await runServeCommand({
    json: true,
    env: {},
    stdout: w.stdout,
    stderr: w.stderr,
  });
  assert.equal(code, 1);
  assert.equal(w.buckets.out, "", "no listening output on failure");
  const error = JSON.parse(w.buckets.err.trim());
  assert.equal(error.ok, false);
  assert.match(error.error.code, /ROOST-E-/);
  assert.match(error.error.message, /ROOST_AI_BASE_URL is required/);
});

test("roost sandbox --headless answers line-delimited JSON commands without reading real credentials", async () => {
  await withTempDir(async (dataDir) => {
    const w = capture();
    const code = await runSandboxCommand({
      headless: true,
      env: { ...aiEnv(dataDir), ROOST_QQ_CLIENT_SECRET: "real-qq-secret-must-not-leak" },
      lines: [
        JSON.stringify({ command: "send_message", text: "hello sandbox" }),
        JSON.stringify({ command: "inspect_store" }),
        JSON.stringify({ command: "nope" }),
      ],
      stdout: w.stdout,
      stderr: w.stderr,
    });
    assert.equal(code, 0);
    const lines = w.buckets.out.trim().split("\n");
    const parsed = lines.map((line) => JSON.parse(line));
    assert.equal(parsed[0].ok, true);
    assert.match(parsed[0].replies[0], /回声: hello sandbox/);
    assert.equal(parsed[1].store.dbFile, "roost.db");
    assert.match(parsed[1].store.dataDir, /roost-sandbox-/);
    assert.equal(parsed[2].ok, false);
    assert.equal(parsed[2].error.code, "ROOST-E-SANDBOX-002");
    assert.ok(!w.buckets.out.includes("real-qq-secret-must-not-leak"), "headless output must not leak QQ secret");
    assert.ok(!w.buckets.out.includes(AI_KEY), "headless output must not leak apiKey");
    assert.ok(!w.buckets.err.includes("real-qq-secret-must-not-leak"), "stderr must not leak QQ secret");
  });
});

test("roost sandbox runs a scenario by id via the same runner as test:scenario", async () => {
  await withTempDir(async (dir) => {
    const scenariosDir = join(dir, "scenarios");
    mkdirSync(scenariosDir);
    writeFileSync(join(scenariosDir, "silent.scenario.yaml"), [
      "# SPDX-License-Identifier: MPL-2.0",
      "id: SC-WEB-SANDBOX-001",
      "title: 沙箱场景占位",
      "given:",
      "  platform: qq-official",
      "  appId: test-app",
      "  modules: []",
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
    const w = capture();
    const code = await runSandboxCommand({
      headless: true,
      scenario: "SC-WEB-SANDBOX-001",
      scenariosDir,
      lines: [],
      stdout: w.stdout,
      stderr: w.stderr,
    });
    assert.equal(code, 0);
    const parsed = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(parsed[0].ok, true);
    assert.equal(parsed[0].event, "scenario");
    assert.equal(parsed[0].result.ok, true);
    assert.equal(parsed[0].result.id, "SC-WEB-SANDBOX-001");

    const missing = capture();
    const missingCode = await runSandboxCommand({
      headless: true,
      scenario: "SC-DOES-NOT-EXIST",
      scenariosDir,
      lines: [],
      stdout: missing.stdout,
      stderr: missing.stderr,
    });
    assert.equal(missingCode, 1, "an unknown startup scenario must exit non-zero");
    const missingParsed = missing.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(missingParsed[0].ok, false);
    assert.equal(missingParsed[0].error.code, "ROOST-E-SANDBOX-001");
  });
});

test("roost sandbox --headless serves list_scenarios and run_scenario from the same scenario tools", async () => {
  await withTempDir(async (dir) => {
    const scenariosDir = join(dir, "scenarios");
    mkdirSync(scenariosDir);
    writeFileSync(join(scenariosDir, "silent.scenario.yaml"), [
      "# SPDX-License-Identifier: MPL-2.0",
      "id: SC-WEB-HEADLESS-001",
      "title: 沙箱场景占位",
      "given:",
      "  platform: qq-official",
      "  appId: test-app",
      "  modules: []",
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
    const w = capture();
    const code = await runSandboxCommand({
      headless: true,
      scenariosDir,
      lines: [
        JSON.stringify({ command: "list_scenarios" }),
        JSON.stringify({ command: "run_scenario", id: "SC-WEB-HEADLESS-001" }),
        JSON.stringify({ command: "run_scenario", id: "SC-MISSING-999" }),
        JSON.stringify({ command: "send_message", text: "after-scenarios" }),
      ],
      stdout: w.stdout,
      stderr: w.stderr,
    });
    assert.equal(code, 0);
    const parsed = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].ok, true);
    assert.deepEqual(parsed[0].scenarios, [{ id: "SC-WEB-HEADLESS-001", title: "沙箱场景占位", path: "silent.scenario.yaml" }]);
    assert.equal(parsed[1].ok, true);
    assert.equal(parsed[1].result.ok, true);
    assert.equal(parsed[1].result.id, "SC-WEB-HEADLESS-001");
    assert.equal(parsed[2].ok, false);
    assert.equal(parsed[2].error.code, "ROOST-E-SANDBOX-001");
    assert.equal(parsed[3].ok, true, "JSON line protocol continues after scenario errors");
    assert.match(parsed[3].replies[0], /回声: after-scenarios/);
  });
});

test("roost sandbox startup scenario that fails expectations exits 1", async () => {
  await withTempDir(async (dir) => {
    const scenariosDir = join(dir, "scenarios");
    mkdirSync(scenariosDir);
    writeFileSync(join(scenariosDir, "fail.scenario.yaml"), [
      "# SPDX-License-Identifier: MPL-2.0",
      "id: SC-WEB-FAIL-001",
      "title: 故意失败的沙箱场景",
      "given:",
      "  platform: qq-official",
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
    ].join("\n"), "utf8");
    const w = capture();
    const code = await runSandboxCommand({
      headless: true,
      scenario: "SC-WEB-FAIL-001",
      scenarioModules: { echo: createEchoModule },
      scenariosDir,
      lines: [],
      stdout: w.stdout,
      stderr: w.stderr,
    });
    assert.equal(code, 1, "a failing startup scenario must exit non-zero");
    const parsed = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(parsed[0].ok, true);
    assert.equal(parsed[0].result.ok, false);
    assert.ok(parsed[0].result.diff.length > 0);
  });
});

test("createScenarioTools discovers scenarios dynamically and rejects escaping paths", async () => {
  await withTempDir(async (dir) => {
    const scenariosDir = join(dir, "scenarios");
    mkdirSync(scenariosDir);
    writeFileSync(join(scenariosDir, "a.scenario.yaml"), [
      "# SPDX-License-Identifier: MPL-2.0",
      "id: SC-TOOLS-001",
      "given:",
      "  modules: []",
      "when: []",
      "expect:",
      "  silent: true",
      "",
    ].join("\n"), "utf8");
    const tools = createScenarioTools({ dir: scenariosDir });
    const listed = tools.listScenarios();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "SC-TOOLS-001");
    assert.equal(listed[0].path, "a.scenario.yaml");
    const result = await tools.runScenario({ id: "SC-TOOLS-001" });
    assert.equal(result.ok, true);
    await assert.rejects(tools.runScenario({ path: "../outside.yaml" }), /escapes the scenario directory/);
    await assert.rejects(tools.runScenario({ id: "SC-MISSING" }), /scenario not found/);
  });
});

test("roost serve disposes the runtime when the server fails to listen", async () => {
  await withTempDir(async (dataDir) => {
    const net = await import("node:net");
    const blocker = net.createServer();
    await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = blocker.address().port;
    let disposed = 0;
    const stubRuntime = {
      summary: { model: "stub", dataDir, mode: "local", adapters: ["local"], modules: [], owners: 0, admins: 0, groupDefaultEnabled: true, chatBotId: "local-bot", baseUrl: "https://stub" },
      status: () => ({ ok: true, mode: "local", state: "ready", summary: {}, adapters: [], fibers: [] }),
      ctx: { on: () => () => {} },
      local: undefined,
      dispose: async () => { disposed += 1; },
    };
    const w = capture();
    const code = await runServeCommand({
      json: true,
      port: occupiedPort,
      env: aiEnv(dataDir),
      createRuntime: async () => stubRuntime,
      stdout: w.stdout,
      stderr: w.stderr,
    });
    blocker.close();
    assert.equal(code, 1);
    assert.equal(w.buckets.out, "", "no listening output when the port is occupied");
    assert.equal(disposed, 1, "runtime must be disposed when the server fails to listen");
  });
});

test("roost sandbox non-headless WebUI prints URL and cleans up on abort", async () => {
  const w = capture();
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 200);
  const code = await runSandboxCommand({
    json: true,
    port: 0,
    signal: controller.signal,
    handleSignals: false,
    stdout: w.stdout,
    stderr: w.stderr,
  });
  clearTimeout(abortTimer);
  assert.equal(code, 0);
  const parsed = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(parsed[0].event, "listening");
  assert.equal(parsed[0].mode, "sandbox");
  assert.match(parsed[0].url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(parsed[0].dataDir.length > 0);
  assert.equal(existsSync(parsed[0].dataDir), false, "default sandbox data dir is cleaned up after shutdown");
});
