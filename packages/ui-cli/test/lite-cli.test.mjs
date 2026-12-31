// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildLiteCli } from "../../../scripts/build-lite-cli.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = join(here, "..", "..", "..");
const buildScript = join(root, "scripts", "build-lite-cli.mjs");
const distEntry = join(root, "packages", "cli", "dist", "cli.js");
const hasBuild = existsSync(distEntry) && existsSync(join(root, "packages", "ui-cli", "dist", "catalog.js"));

function cleanEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    TEMP: process.env.TEMP ?? tmpdir(),
    TMP: process.env.TMP ?? tmpdir(),
    ...extra,
  };
}

function execNode(args, options = {}) {
  return spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 30_000,
    ...options,
    env: cleanEnv(options.env),
  });
}

function dirStats(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  }
  return { bytes, files };
}

function assertZeroInstallResolution(outDir, names) {
  assert.ok(names.includes("@roost/cli"));
  assert.ok(names.includes("@roost/ui-cli"));
  assert.ok(names.includes("@roost/runtime"));
  assert.ok(names.includes("@roost/adapter-local"));
  for (const name of names) {
    const pkgDir = join(outDir, "node_modules", ...name.split("/"));
    assert.equal(existsSync(join(pkgDir, "package.json")), true, `${name} package.json copied`);
    if (name !== "@roost/cli") {
      assert.equal(existsSync(join(pkgDir, "dist", "index.js")), true, `${name} dist copied`);
    }
    assert.equal(existsSync(join(pkgDir, "src")), false, `${name} src must not be copied`);
  }
  assert.equal(existsSync(join(outDir, "node_modules", ".modules.yaml")), false, "no pnpm store metadata");
}

test("lite-cli refuses unsafe output paths and invalid CLI arguments", () => {
  assert.throws(() => buildLiteCli(root), /refusing to write/);
  assert.throws(() => buildLiteCli(join(root, "packages", "ui-cli", "lite-out")), /refusing to write/);
  const missingValue = spawnSync(process.execPath, [buildScript, "--out"], { encoding: "utf8" });
  assert.equal(missingValue.status, 1);
  assert.match(missingValue.stderr, /--out requires a directory path/);
});

test("lite-cli artifact runs version/help/doctor/audit offline from isolated directory without repo node_modules", { skip: !hasBuild && "dist not built" }, () => {
  const base = mkdtempSync(join(tmpdir(), "roost-lite-out-"));
  const cwd = mkdtempSync(join(tmpdir(), "roost-lite-cwd-"));
  try {
    const outDir = join(base, "nested", "lite-cli");
    const built = buildLiteCli(outDir);
    assert.ok(built.packages.includes("@roost/cli"));
    const actual = dirStats(outDir);
    assert.equal(built.bytes, actual.bytes);
    assert.equal(built.files, actual.files);
    assert.ok(actual.bytes < 5 * 1024 * 1024, `lite-cli size should stay small, got ${actual.bytes}`);
    assertZeroInstallResolution(outDir, built.packages);

    const entry = join(outDir, "roost.mjs");
    const options = { cwd, env: {} };
    const version = execNode([entry, "version", "--json"], options);
    assert.equal(version.status, 0, version.stderr);
    assert.deepEqual(JSON.parse(version.stdout), { name: "@roost/cli", version: "0.1.0" });

    const help = execNode([entry, "--help"], options);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /\brun\b/);
    assert.match(help.stdout, /\bchat\b/);

    const doctor = execNode([entry, "doctor", "--json"], options);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.equal(JSON.parse(doctor.stdout).ok, true);

    const unknown = execNode([entry, "no-such-cmd", "--json"], options);
    assert.equal(unknown.status, 2);
    assert.equal(JSON.parse(unknown.stderr).error.code, "ROOST-E-CLI-001");

    const audit = execNode([entry, "audit", "--tests", "--json"], { cwd: root, env: {} });
    assert.equal(audit.status, 0, audit.stderr || audit.stdout);
    const auditReport = JSON.parse(audit.stdout);
    assert.equal(auditReport.ok, true);
    const expectedCommands = JSON.parse(readFileSync(join(root, "docs", "commands.json"), "utf8")).commands.length;
    assert.equal(auditReport.summary.commands, expectedCommands);
    assert.equal(auditReport.summary.scenarios, 13);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("lite-cli chat/run config errors and offline mock chat work in isolated artifact", { skip: !hasBuild && "dist not built" }, () => {
  const base = mkdtempSync(join(tmpdir(), "roost-lite-run-"));
  try {
    const outDir = join(base, "lite");
    buildLiteCli(outDir);
    const entry = join(outDir, "roost.mjs");
    const apiKey = "sk-lite-fake-key-77889900";

    const chatMissing = execNode([entry, "chat", "--json"], { cwd: base, env: {} });
    assert.equal(chatMissing.status, 1);
    assert.equal(chatMissing.stdout, "");
    assert.equal(JSON.parse(chatMissing.stderr.trim()).error.code, "ROOST-E-RUNTIME-001");

    const chatBlankKey = execNode([entry, "chat", "--json"], {
      cwd: base,
      env: { ROOST_AI_BASE_URL: "https://api.example.test/v1", ROOST_AI_API_KEY: "   ", ROOST_AI_MODEL: "m" },
    });
    assert.equal(chatBlankKey.status, 1);
    assert.equal(JSON.parse(chatBlankKey.stderr.trim()).error.code, "ROOST-E-RUNTIME-001");

    const runMissingQq = execNode([entry, "run", "--json"], {
      cwd: base,
      env: { ROOST_AI_BASE_URL: "https://api.example.test/v1", ROOST_AI_API_KEY: apiKey, ROOST_AI_MODEL: "m" },
    });
    assert.equal(runMissingQq.status, 1);
    assert.equal(runMissingQq.stdout, "");
    assert.equal(JSON.parse(runMissingQq.stderr.trim()).error.code, "ROOST-E-RUNTIME-001");
    assert.ok(!runMissingQq.stderr.includes(apiKey));

    const preload = join(base, "mock-fetch.mjs");
    writeFileSync(preload, [
      'globalThis.fetch = async (_url, init) => {',
      '  if (!String(init?.headers?.authorization ?? "").includes("sk-lite-fake")) throw new Error("unexpected auth");',
      '  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "lite-pong" }, finish_reason: "stop" }] }), { status: 200 });',
      '};',
      "",
    ].join("\n"), "utf8");

    const chatMock = execNode(["--import", pathToFileURL(preload).href, entry, "chat", "--json"], {
      cwd: base,
      input: "hello lite\n/exit\n",
      env: {
        ROOST_AI_BASE_URL: "http://127.0.0.1:9/v1",
        ROOST_AI_API_KEY: apiKey,
        ROOST_AI_MODEL: "lite-model",
        ROOST_DATA_DIR: join(base, "chat-data"),
      },
    });
    assert.equal(chatMock.status, 0, chatMock.stderr);
    assert.ok(!chatMock.stdout.includes(apiKey));
    assert.ok(!chatMock.stderr.includes(apiKey));
    const events = chatMock.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((e) => e.event), ["ready", "reply", "closed"]);
    assert.equal(events[1].text, "lite-pong");
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("lite-cli bundles @roost/ui-web with copied static assets for serve/sandbox", { skip: !hasBuild && "dist not built" }, () => {
  const out = mkdtempSync(join(tmpdir(), "roost-lite-uiweb-"));
  try {
    const result = buildLiteCli(join(out, "lite"));
    assert.ok(result.packages.includes("@roost/ui-web"), "ui-web must be in the dependency closure");
    assert.ok(result.packages.includes("@roost/ui-cli"));
    const uiWebAssets = join(out, "lite", "node_modules", "@roost", "ui-web", "assets");
    assert.equal(existsSync(join(uiWebAssets, "index.html")), true, "index.html copied");
    assert.equal(existsSync(join(uiWebAssets, "sandbox.html")), true, "sandbox.html copied");
    assert.equal(existsSync(join(uiWebAssets, "app.js")), true, "app.js copied");
    assert.equal(existsSync(join(out, "lite", "node_modules", "@roost", "ui-web", "manifest.json")), true, "manifest copied");
    assert.equal(existsSync(join(out, "lite", "node_modules", "@roost", "ui-web", "dist", "server.js")), true, "server dist copied");
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("lite-cli sandbox --headless answers send_message offline from isolated artifact", { skip: !hasBuild && "dist not built" }, () => {
  const base = mkdtempSync(join(tmpdir(), "roost-lite-sandbox-"));
  const cwd = mkdtempSync(join(tmpdir(), "roost-lite-sandbox-cwd-"));
  try {
    const result = buildLiteCli(join(base, "lite"));
    const entry = join(result.out, "roost.mjs");
    const run = execNode([entry, "sandbox", "--headless"], {
      cwd,
      input: `${JSON.stringify({ command: "send_message", text: "lite sandbox" })}\n${JSON.stringify({ command: "inspect_store" })}\n`,
    });
    assert.equal(run.status, 0, run.stderr);
    const events = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events[0].ok, true);
    assert.match(events[0].replies[0], /回声: lite sandbox/);
    assert.equal(events[1].store.dbFile, "roost.db");
    assert.ok(!run.stdout.includes("sk-lite-fake"), "no real credentials in sandbox output");
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
