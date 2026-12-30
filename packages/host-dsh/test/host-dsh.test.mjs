// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HOST_SERVICE,
  PROBE_MODULE_NAME,
  PROBE_PING_EVENT,
  PROBE_PONG_EVENT,
  PROBE_SERVICE,
  apply,
  inject,
  name,
  resolveDataDir,
  resolveEvidenceTarget,
} from "../src/index.ts";
import { validateManifest } from "../../sdk/src/index.ts";

function createFakeCtx({ withLogger = true } = {}) {
  const logs = [];
  const effects = [];
  const services = new Map();
  const listeners = new Map();
  const ctx = {
    logs,
    effects,
    services,
    provide(serviceName, value) {
      services.set(serviceName, value);
      return () => services.delete(serviceName);
    },
    get(serviceName) {
      return services.get(serviceName);
    },
    on(event, handler) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler);
      listeners.set(event, set);
      return () => set.delete(handler);
    },
    emit(event, ...args) {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(...args);
    },
    effect(setup) {
      const cleanup = setup();
      if (typeof cleanup === "function") effects.push(cleanup);
      return () => {};
    },
    async dispose() {
      for (const cleanup of effects.splice(0).reverse()) await cleanup();
      services.clear();
      listeners.clear();
    },
  };
  if (withLogger) {
    ctx.logger = { info: (line) => logs.push(String(line)) };
  }
  return ctx;
}

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "roost-host-dsh-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("apply mounts the probe module on a fresh kernel and exposes services", async () => {
  await withTempDir(async (dir) => {
    const ctx = createFakeCtx();
    const cleanup = await apply(ctx, { dataDir: dir });
    const runtime = ctx.__roostHost;
    assert.ok(runtime, "runtime handle is attached to the DSH context");
    assert.equal(runtime.kernel.fibers.length, 1);
    const fiber = runtime.kernel.fibers[0];
    assert.equal(fiber.name, PROBE_MODULE_NAME);
    assert.equal(fiber.state, "ACTIVE");
    assert.ok(runtime.kernel.get(HOST_SERVICE));
    const probeService = runtime.kernel.get(PROBE_SERVICE);
    assert.equal(probeService.dataDir, runtime.host.dataDir);
    assert.equal(probeService.node, process.version);
    assert.equal(runtime.probe.timerActive, true);
    await cleanup();
  });
});

test("event round trip succeeds and evidence JSON is written to the data directory", async () => {
  await withTempDir(async (dir) => {
    const ctx = createFakeCtx();
    const cleanup = await apply(ctx, { dataDir: dir, evidence: "evidence.json" });
    const raw = await readFile(join(dir, "evidence.json"), "utf8");
    const evidence = JSON.parse(raw);
    assert.equal(evidence.schema, "roost.host-dsh.evidence@1");
    assert.equal(evidence.plugin, "@roost/host-dsh");
    assert.equal(evidence.node, process.version);
    assert.equal(evidence.platform, process.platform);
    assert.equal(evidence.arch, process.arch);
    assert.equal(evidence.execPath, process.execPath);
    assert.equal(evidence.dataDir, ctx.__roostHost.host.dataDir);
    assert.equal(evidence.kernel.active, "ACTIVE");
    assert.deepEqual(evidence.kernel.fibers.map((f) => [f.name, f.state]), [[PROBE_MODULE_NAME, "ACTIVE"]]);
    assert.equal(evidence.eventRoundTrip.event, PROBE_PING_EVENT);
    assert.equal(evidence.eventRoundTrip.replyEvent, PROBE_PONG_EVENT);
    assert.equal(evidence.eventRoundTrip.ok, true);
    assert.equal(evidence.eventRoundTrip.received.length, 1);
    assert.equal(evidence.eventRoundTrip.received[0].echo, evidence.eventRoundTrip.token);
    assert.equal(evidence.probe.service, PROBE_SERVICE);
    assert.equal(evidence.probe.timerActive, true);
    assert.ok(!Number.isNaN(Date.parse(evidence.timestamp)));
    assert.ok(ctx.logs.some((line) => line.startsWith("HOST-DSH-READY ")));
    assert.ok(ctx.logs.at(-1).includes("roundTrip=ok"));
    await cleanup();
  });
});

test("cleanup disposes kernel fibers, releases probe side effects and removes services", async () => {
  await withTempDir(async (dir) => {
    const ctx = createFakeCtx();
    const cleanup = await apply(ctx, { dataDir: dir });
    const runtime = ctx.__roostHost;
    const kernel = runtime.kernel;
    const probe = runtime.probe;
    await cleanup();
    assert.equal(kernel.fibers.length, 0);
    assert.equal(probe.disposed, true);
    assert.equal(probe.timerActive, false);
    assert.equal(kernel.get(HOST_SERVICE), undefined);
    assert.equal(kernel.get(PROBE_SERVICE), undefined);
    assert.equal(probe.received.length, 1);
    kernel.emit(PROBE_PING_EVENT, "after-dispose");
    assert.equal(probe.received.length, 1);
    await cleanup();
    await ctx.dispose();
    assert.equal(kernel.fibers.length, 0);
  });
});

test("DSH entry exports follow the plugin convention", () => {
  assert.equal(name, "roost-host");
  assert.ok(Array.isArray(inject));
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, "function");
  assert.equal(apply.length, 1);
});

test("repeated apply and cleanup cycles leave no global state behind", async () => {
  await withTempDir(async (dir) => {
    const seen = new Set();
    for (let i = 0; i < 3; i += 1) {
      const cycleDir = join(dir, `cycle-${i}`);
      const ctx = createFakeCtx();
      const cleanup = await apply(ctx, { dataDir: cycleDir });
      const runtime = ctx.__roostHost;
      assert.equal(runtime.kernel.fibers.length, 1);
      assert.equal(runtime.kernel.fibers[0].state, "ACTIVE");
      seen.add(runtime.evidence.eventRoundTrip.token);
      assert.equal(existsSync(join(cycleDir, "evidence.json")), true);
      await cleanup();
      assert.equal(runtime.kernel.fibers.length, 0);
      assert.equal(runtime.probe.disposed, true);
    }
    assert.equal(seen.size, 3);
  });
});

test("two runtimes are isolated and disposing one keeps the other active", async () => {
  await withTempDir(async (dir) => {
    const ctxA = createFakeCtx();
    const ctxB = createFakeCtx();
    const cleanupA = await apply(ctxA, { dataDir: join(dir, "a") });
    const cleanupB = await apply(ctxB, { dataDir: join(dir, "b") });
    const runtimeA = ctxA.__roostHost;
    const runtimeB = ctxB.__roostHost;
    assert.notEqual(runtimeA.kernel, runtimeB.kernel);
    await cleanupA();
    assert.equal(runtimeA.kernel.fibers.length, 0);
    assert.equal(runtimeB.kernel.fibers.length, 1);
    assert.equal(runtimeB.kernel.fibers[0].state, "ACTIVE");
    assert.ok(runtimeB.kernel.get(PROBE_SERVICE));
    await cleanupB();
    assert.equal(runtimeB.kernel.fibers.length, 0);
  });
});

test("invalid DSH context is rejected before any kernel state is created", async () => {
  await assert.rejects(() => apply(null), /invalid DSH context/);
  await assert.rejects(() => apply(undefined), /invalid DSH context/);
  await assert.rejects(() => apply("not-a-context"), /invalid DSH context/);
});

test("evidence write failures surface a clear error and dispose the kernel", async () => {
  await withTempDir(async (dir) => {
    const escapeCtx = createFakeCtx();
    await assert.rejects(
      () => apply(escapeCtx, { dataDir: dir, evidence: "../escape.json" }),
      /failed to write evidence .*escapes data directory/,
    );
    assert.equal(escapeCtx.__roostHost, undefined);
    assert.equal(existsSync(join(dir, "..", "escape.json")), false);

    const filePath = join(dir, "not-a-directory");
    await writeFile(filePath, "x", "utf8");
    const unwritableCtx = createFakeCtx();
    await assert.rejects(
      () => apply(unwritableCtx, { dataDir: filePath, evidence: "evidence.json" }),
      /failed to write evidence/,
    );
    assert.equal(unwritableCtx.__roostHost, undefined);
  });
});

test("apply falls back to console.log when the DSH context has no logger", async () => {
  await withTempDir(async (dir) => {
    const lines = [];
    const originalLog = console.log;
    console.log = (line) => lines.push(String(line));
    try {
      const ctx = createFakeCtx({ withLogger: false });
      const cleanup = await apply(ctx, { dataDir: dir });
      assert.ok(lines.some((line) => line.startsWith("HOST-DSH-READY ")));
      await cleanup();
    } finally {
      console.log = originalLog;
    }
  });
});

test("data directory and evidence target resolution follow environment overrides", () => {
  assert.equal(resolveDataDir({ ROOST_DATA_DIR: "D:/roost-data" }), "D:/roost-data");
  assert.equal(resolveDataDir({ TEMP: "C:/temp/" }), "C:/temp/roost-host-dsh");
  assert.equal(resolveDataDir({ TMPDIR: "/tmp" }), "/tmp/roost-host-dsh");
  assert.equal(resolveDataDir({ TMP: "/var/tmp" }), "/var/tmp/roost-host-dsh");
  assert.equal(resolveDataDir({}), "./roost-host-dsh");
  assert.equal(resolveEvidenceTarget({ ROOST_HOST_DSH_EVIDENCE: "custom.json" }), "custom.json");
  assert.equal(resolveEvidenceTarget({}), "evidence.json");
});

test("manifest.json is accepted by validateManifest", async () => {
  const url = new URL("../manifest.json", import.meta.url);
  const manifest = JSON.parse(await readFile(fileURLToPath(url), "utf8"));
  const result = validateManifest(manifest);
  assert.deepEqual(result, { ok: true, errors: [] });
  assert.equal(manifest.kind, "shell");
  assert.deepEqual(manifest.platforms, ["dsh"]);
  assert.equal(manifest.license, "MPL-2.0");
  assert.equal(manifest.api, 1);
  assert.equal(manifest.engines.kernel, "^0.1.0");
});
