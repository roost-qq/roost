// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MAX_CHAT_LINE_LENGTH, runAgentCli, runChatCommand, runRunCommand } from "../src/agent-cli.ts";

const AI_KEY = "sk-cli-fake-ai-key-3141592653";
const QQ_SECRET = "qq-cli-fake-secret-271828";

const here = fileURLToPath(new URL(".", import.meta.url));
const cliTs = join(here, "..", "..", "cli", "src", "cli.ts");
const loaderUrl = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;

function aiEnv(dataDir, extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    ROOST_AI_BASE_URL: "https://mock-ai.test/v1",
    ROOST_AI_API_KEY: AI_KEY,
    ROOST_AI_MODEL: "mock-model",
    ROOST_AI_MAX_RETRIES: "0",
    ROOST_DATA_DIR: dataDir,
    ...extra,
  };
}

function captureWriters() {
  const buckets = { out: "", err: "" };
  return {
    buckets,
    stdout: (text) => { buckets.out += text; },
    stderr: (text) => { buckets.err += text; },
  };
}

function mockAiFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body, headers: init?.headers });
    const content = responder ? responder(body, calls.length) : `echo:${body.messages.at(-1).content}`;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], model: "mock-model" }), { status: 200 });
  };
  return { fn, calls };
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-ui-cli-test-"));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
}

test("roost chat answers via local runtime and handles commands without leaking secrets", async () => {
  await withTempDir(async (dataDir) => {
    const w = captureWriters();
    const mock = mockAiFetch((body) => `reply:${body.messages.at(-1).content}`);
    const code = await runChatCommand({
      json: true,
      env: aiEnv(dataDir),
      lines: ["", "   ", "hello", "/help", "/status", "/reset"],
      fetchImpl: mock.fn,
      stdout: w.stdout,
      stderr: w.stderr,
    });
    assert.equal(code, 0);
    assert.ok(!w.buckets.out.includes(AI_KEY), "stdout must not contain apiKey");
    assert.ok(!w.buckets.err.includes(AI_KEY), "stderr must not contain apiKey");
    const events = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events[0].event, "ready");
    assert.equal(events[0].mode, "local");
    assert.equal(events[0].summary.model, "mock-model");
    assert.equal(events.at(-1).event, "closed");
    const replies = events.filter((event) => event.event === "reply").map((event) => event.text);
    assert.equal(replies.length, 4);
    assert.equal(replies[0], "reply:hello");
    assert.match(replies[1], /可用指令/);
    assert.equal(replies[2], "无权限：仅所有者或管理员可查看状态。");
    assert.equal(replies[3], "已重置当前会话历史。");
    assert.equal(mock.calls.length, 1);
  });
});

test("chat text mode writes only replies to stdout, honors owner config and clean chat plain errors", async () => {
  await withTempDir(async (dataDir) => {
    const w = captureWriters();
    const code = await runChatCommand({
      env: aiEnv(dataDir, { ROOST_OWNERS: "local:local-user" }),
      lines: ["/status"],
      fetchImpl: mockAiFetch(() => "unused").fn,
      stdout: w.stdout,
      stderr: w.stderr,
      logger: () => {},
    });
    assert.equal(code, 0);
    assert.match(w.buckets.out, /模型: mock-model/);
    assert.doesNotMatch(w.buckets.out, /可用指令/);

    const plainErr = captureWriters();
    const failCode = await runChatCommand({ env: {}, stdout: plainErr.stdout, stderr: plainErr.stderr });
    assert.equal(failCode, 1);
    assert.equal(plainErr.buckets.out, "");
    assert.match(plainErr.buckets.err, /ROOST_AI_BASE_URL is required/);
  });
});

test("chat sanitizes control characters, rejects overlong lines and stops at /exit", async () => {
  await withTempDir(async (dataDir) => {
    const w = captureWriters();
    const mock = mockAiFetch((body) => `got:${body.messages.at(-1).content}`);
    const overlong = "z".repeat(MAX_CHAT_LINE_LENGTH + 5);
    const code = await runChatCommand({
      json: false,
      env: aiEnv(dataDir),
      lines: ["", "a\u0000\u0007b", overlong, "/exit", "must-not-run"],
      fetchImpl: mock.fn,
      stdout: w.stdout,
      stderr: w.stderr,
      logger: () => {},
    });
    assert.equal(code, 0);
    assert.equal(w.buckets.out, "got:ab\n");
    assert.equal(mock.calls.length, 1);
    assert.match(w.buckets.err, /exceeds maximum length/);
  });
});

test("chat exits cleanly on SIGINT via process handler and on external AbortSignal", async () => {
  await withTempDir(async (dataDir) => {
    for (const mode of ["process-sigint", "abort-signal"]) {
      const w = captureWriters();
      const source = {
        closed: false,
        start(onLine, onEnd) { this.onLine = onLine; this.onEnd = onEnd; },
        close() { this.closed = true; },
      };
      const controller = new AbortController();
      const baselineSigint = process.listenerCount("SIGINT");
      const baselineSigterm = process.listenerCount("SIGTERM");
      const pending = runChatCommand({
        json: true,
        env: aiEnv(dataDir),
        source,
        handleSignals: true,
        signal: controller.signal,
        fetchImpl: mockAiFetch(() => "never").fn,
        stdout: w.stdout,
        stderr: w.stderr,
      });
      for (let i = 0; i < 50 && !w.buckets.out.includes('"ready"'); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(w.buckets.out.includes('"ready"'), `${mode} ready emitted`);
      if (mode === "process-sigint") process.emit("SIGINT");
      else controller.abort();
      assert.equal(await pending, 0);
      assert.equal(source.closed, true);
      assert.ok(w.buckets.out.includes('"closed"'));
      assert.equal(process.listenerCount("SIGINT"), baselineSigint);
      assert.equal(process.listenerCount("SIGTERM"), baselineSigterm);
    }
  });
});

test("roost chat reports missing AI configuration as structured error exit 1", async () => {
  const w = captureWriters();
  const code = await runChatCommand({ json: true, env: {}, stdout: w.stdout, stderr: w.stderr });
  assert.equal(code, 1);
  assert.equal(w.buckets.out, "");
  const parsed = JSON.parse(w.buckets.err.trim());
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "ROOST-E-RUNTIME-001");

  const cliRes = spawnSync(process.execPath, ["--import", loaderUrl, cliTs, "chat", "--json"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot },
  });
  assert.equal(cliRes.status, 1);
  assert.equal(cliRes.stdout, "");
  assert.equal(JSON.parse(cliRes.stderr.trim()).error.code, "ROOST-E-RUNTIME-001");
});

test("roost run reports missing QQ configuration without network or listening", async () => {
  await withTempDir(async (dataDir) => {
    const w = captureWriters();
    const mock = mockAiFetch(() => "no");
    const code = await runRunCommand({
      json: true,
      env: aiEnv(dataDir, { ROOST_QQ_APP_ID: "qq-app-only" }),
      fetchImpl: mock.fn,
      stdout: w.stdout,
      stderr: w.stderr,
    });
    assert.equal(code, 1);
    assert.equal(w.buckets.out, "");
    assert.equal(mock.calls.length, 0);
    const parsed = JSON.parse(w.buckets.err.trim());
    assert.equal(parsed.error.code, "ROOST-E-RUNTIME-001");
    assert.ok(!w.buckets.err.includes(AI_KEY));
  });
});

function fakeQqModuleFactory(botReadyPromise, opts = {}) {
  const state = { closed: 0, fail: opts.fail };
  return {
    state,
    module: {
      name: "fake-qq-cli",
      apply(ctx, cfg) {
        if (opts.fail) {
          ctx.effect(() => () => { state.closed += 1; });
          throw opts.fail;
        }
        const bot = {
          id: cfg.appId,
          ready: botReadyPromise ?? Promise.resolve(),
          async send(message) { return { id: message.id }; },
          async close() { state.closed += 1; },
        };
        ctx.provide("adapter.qq-official@1", bot);
        ctx.provide("adapter.qq-official.capabilities@1", { markdown: false, maxTextLen: 2000 });
        ctx.effect(() => () => bot.close());
      },
    },
  };
}

test("roost run emits listening JSON only after readiness and cleans up on abort", async () => {
  await withTempDir(async (dataDir) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fake = fakeQqModuleFactory(gate);
    const w = captureWriters();
    const controller = new AbortController();
    const env = aiEnv(dataDir, { ROOST_QQ_APP_ID: "qq-app-42", ROOST_QQ_CLIENT_SECRET: QQ_SECRET });
    const pending = runRunCommand({
      json: true,
      env,
      adapterModule: fake.module,
      signal: controller.signal,
      stdout: w.stdout,
      stderr: w.stderr,
      logger: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(w.buckets.out, "", "no listening before gateway ready");
    release();
    for (let i = 0; i < 100 && !w.buckets.out.includes("listening"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const lines = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].event, "listening");
    assert.equal(lines[0].mode, "qq");
    assert.equal(lines[0].appId, "qq-app-42");
    assert.ok(!w.buckets.out.includes(QQ_SECRET));
    controller.abort();
    assert.equal(await pending, 0);
    assert.equal(fake.state.closed, 1);
    assert.equal(w.buckets.out.trim().split("\n").length, 1, "listening printed only once");

    const plainW = captureWriters();
    const plainFake = fakeQqModuleFactory();
    const plainCode = await runRunCommand({
      env: aiEnv(join(dataDir, "plain"), { ROOST_QQ_APP_ID: "qq-app-42", ROOST_QQ_CLIENT_SECRET: QQ_SECRET }),
      adapterModule: plainFake.module,
      wait: false,
      stdout: plainW.stdout,
      stderr: plainW.stderr,
      logger: () => {},
    });
    assert.equal(plainCode, 0);
    assert.equal(plainW.buckets.out.trim(), "roost run: listening as qq-app-42");
    assert.equal(plainFake.state.closed, 1);
  });
});

test("run startup failure and signal close paths redact secrets and return non-zero without listening", async () => {
  await withTempDir(async (dataDir) => {
    const boom = new Error(`gateway refused ${QQ_SECRET} and ${AI_KEY}`);
    const fake = fakeQqModuleFactory(undefined, { fail: boom });
    const w = captureWriters();
    const code = await runRunCommand({
      json: true,
      env: aiEnv(dataDir, { ROOST_QQ_APP_ID: "qq-app-1", ROOST_QQ_CLIENT_SECRET: QQ_SECRET }),
      adapterModule: fake.module,
      stdout: w.stdout,
      stderr: w.stderr,
      logger: () => {},
    });
    assert.equal(code, 1);
    assert.equal(w.buckets.out, "");
    const err = JSON.parse(w.buckets.err.trim());
    assert.equal(err.error.code, "ROOST-E-RUNTIME-003");
    assert.ok(!w.buckets.err.includes(QQ_SECRET));
    assert.ok(!w.buckets.err.includes(AI_KEY));
    assert.equal(fake.state.closed, 1);

    const sigFake = fakeQqModuleFactory();
    const sigW = captureWriters();
    const signalPending = runRunCommand({
      env: aiEnv(join(dataDir, "sig"), { ROOST_QQ_APP_ID: "qq-app-2", ROOST_QQ_CLIENT_SECRET: QQ_SECRET }),
      adapterModule: sigFake.module,
      handleSignals: true,
      stdout: sigW.stdout,
      stderr: sigW.stderr,
      logger: () => {},
    });
    for (let i = 0; i < 100 && !sigW.buckets.out.includes("listening"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(sigW.buckets.out.includes("listening"), true);
    process.emit("SIGTERM");
    assert.equal(await signalPending, 0);
    assert.equal(sigFake.state.closed, 1);
  });
});

test("runAgentCli dispatches run/chat and unknown command code", async () => {
  assert.equal(await runAgentCli("bogus"), 2);
  assert.equal(await runAgentCli("chat", { env: {}, stdout: () => {}, stderr: () => {} }), 1);
});

test("cli.ts dispatches run/chat errors and unknown arguments with documented exit codes", () => {
  const baseEnvClean = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot };
  const runMissing = spawnSync(process.execPath, ["--import", loaderUrl, cliTs, "run", "--json"], { encoding: "utf8", env: baseEnvClean });
  assert.equal(runMissing.status, 1);
  assert.equal(runMissing.stdout, "");
  assert.equal(JSON.parse(runMissing.stderr.trim()).error.code, "ROOST-E-RUNTIME-001");

  const unknownOpt = spawnSync(process.execPath, ["--import", loaderUrl, cliTs, "chat", "--bogus", "--json"], { encoding: "utf8", env: baseEnvClean });
  assert.equal(unknownOpt.status, 2);
  assert.equal(JSON.parse(unknownOpt.stderr.trim()).error.code, "ROOST-E-CLI-003");

  const positional = spawnSync(process.execPath, ["--import", loaderUrl, cliTs, "run", "extra", "--json"], { encoding: "utf8", env: baseEnvClean });
  assert.equal(positional.status, 2);
  assert.equal(JSON.parse(positional.stderr.trim()).error.code, "ROOST-E-CLI-003");

  const help = spawnSync(process.execPath, ["--import", loaderUrl, cliTs, "--help"], { encoding: "utf8", env: baseEnvClean });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\brun\s+Run the full QQ/);
  assert.match(help.stdout, /\bchat\s+Interactive local/);
});

test("spawned roost chat handles piped stdin EOF and /exit with offline mock model", async () => {
  await withTempDir(async (dir) => {
    const preload = join(dir, "mock-fetch.mjs");
    writeFileSync(preload, [
      'globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "child-reply" }, finish_reason: "stop" }], model: "mock" }), { status: 200 });',
      "",
    ].join("\n"), "utf8");

    const runChild = (input, extraEnv = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", loaderUrl, "--import", pathToFileURL(preload).href, cliTs, "chat", "--json"], {
          cwd: dir,
          env: aiEnv(join(dir, "child-data"), extraEnv),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { out += chunk; });
        child.stderr.on("data", (chunk) => { err += chunk; });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, out, err }));
        child.stdin.write(input);
        child.stdin.end();
      });

    const eofRun = await runChild("hello from child\n");
    assert.equal(eofRun.code, 0, eofRun.err);
    assert.ok(!eofRun.out.includes(AI_KEY));
    assert.ok(!eofRun.err.includes(AI_KEY));
    const eofEvents = eofRun.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(eofEvents.map((e) => e.event), ["ready", "reply", "closed"]);
    assert.equal(eofEvents[1].text, "child-reply");

    const exitRun = await runChild("/help\n/exit\nignored\n");
    assert.equal(exitRun.code, 0, exitRun.err);
    const exitEvents = exitRun.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(exitEvents.filter((e) => e.event === "reply").length, 1);
    assert.match(exitEvents.find((e) => e.event === "reply").text, /可用指令/);
  });
});

function makeStubLocalAdapter(botId) {
  const listeners = new Set();
  return {
    id: botId,
    platform: "local",
    capabilities: { markdown: false, maxTextLen: 4000 },
    ready: Promise.resolve(),
    emitInbound() {
      return { id: "stub" };
    },
    onSend(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send() { return { id: "s" }; },
    async close() { listeners.clear(); },
  };
}

test("chat emits ready event only after adapter module readiness and none on startup failure", async () => {
  await withTempDir(async (dataDir) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let cleanupRan = 0;
    const slowModule = {
      name: "slow-local",
      async apply(ctx, cfg) {
        ctx.effect(() => () => { cleanupRan += 1; });
        await gate;
        ctx.provide("adapter.local@1", makeStubLocalAdapter(cfg.botId));
        ctx.provide("adapter.local.capabilities@1", { markdown: false, maxTextLen: 4000 });
      },
    };
    const w = captureWriters();
    const pending = runChatCommand({
      json: true,
      env: aiEnv(dataDir),
      adapterModule: slowModule,
      lines: [],
      fetchImpl: mockAiFetch(() => "no").fn,
      stdout: w.stdout,
      stderr: w.stderr,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(w.buckets.out, "", "chat must not emit ready before adapter is ready");
    release();
    assert.equal(await pending, 0);
    const events = w.buckets.out.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((e) => e.event), ["ready", "closed"]);
    assert.equal(cleanupRan, 1);

    const failW = captureWriters();
    const failCode = await runChatCommand({
      json: true,
      env: aiEnv(dataDir, { ROOST_DATA_DIR: join(dataDir, "fail") }),
      adapterModule: { name: "broken-local", apply() { throw new Error("local adapter init failed"); } },
      fetchImpl: mockAiFetch(() => "no").fn,
      stdout: failW.stdout,
      stderr: failW.stderr,
    });
    assert.equal(failCode, 1);
    assert.equal(failW.buckets.out, "", "no ready/listening on chat startup failure");
    assert.equal(JSON.parse(failW.buckets.err.trim()).error.code, "ROOST-E-RUNTIME-003");
    assert.ok(!failW.buckets.err.includes(AI_KEY));
  });
});
