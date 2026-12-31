// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const shellFile = join(packageRoot, "android", "app", "src", "main", "assets", "roost", "shell.js");

function createContextState() {
  return {
    services: new Map(),
    listeners: new Map(),
    effects: [],
    fibers: [],
    disposed: false,
  };
}

function activatePlugin(api, state, mod) {
  if (state.disposed) throw new Error("context disposed");
  for (const dep of mod.inject || []) {
    if (!state.services.has(dep)) throw new Error(`missing service ${dep}`);
  }
  const fiber = { id: state.fibers.length + 1, state: "ACTIVE" };
  state.fibers.push(fiber);
  const disposer = mod.apply(api);
  if (typeof disposer === "function") state.effects.push(disposer);
  return fiber;
}

async function disposeContext(state) {
  state.disposed = true;
  while (state.effects.length > 0) {
    const fn = state.effects.pop();
    if (typeof fn === "function") fn();
  }
  for (const fiber of state.fibers) fiber.state = "DISPOSED";
  state.services.clear();
  state.fibers.length = 0;
}

function createContextApi(state) {
  const api = {
    fibers: state.fibers,
    provide(name, value) {
      if (state.disposed) throw new Error("context disposed");
      state.services.set(name, value);
    },
    has(name) {
      return state.services.has(name);
    },
    get(name) {
      return state.services.get(name);
    },
    on(event, fn) {
      if (!state.listeners.has(event)) state.listeners.set(event, []);
      state.listeners.get(event).push(fn);
    },
    emit(event, payload) {
      for (const fn of state.listeners.get(event) || []) fn(payload);
    },
    effect(fn) {
      state.effects.push(fn());
    },
    plugin(mod) {
      return activatePlugin(api, state, mod);
    },
    async dispose() {
      await disposeContext(state);
    },
  };
  return api;
}

function createFakeKernel() {
  return {
    createContext() {
      return createContextApi(createContextState());
    },
  };
}

function createHarness(options = {}) {
  const store = new Map(Object.entries(options.store || {}));
  const files = new Map(Object.entries(options.files || {}));
  const logs = [];
  const probe = options.probe || {};
  const status = Object.assign(
    {
      version: 1,
      path: "/data/state.json",
      status: "LOADED",
      degraded: false,
      readOnly: false,
      reason: null,
      closed: false,
    },
    options.status || {},
  );
  let uuidSeq = 0;
  const readOnly = Boolean(options.readOnly);
  const writeGuard = () => {
    if (readOnly) throw new Error("store: read-only (FUTURE_VERSION): unsupported future version");
  };
  return {
    store,
    files,
    logs,
    bridge: {
      __roost_arch: () => "x86_64",
      __roost_data_dir: () => "/data",
      __roost_now: () => 1700000000000,
      __roost_uuid: () => `uuid-${++uuidSeq}`,
      __roost_sha256: () => "a".repeat(64),
      __roost_log: (level, message) => {
        logs.push(`${level}: ${message}`);
      },
      __roost_fs_read: (file) => {
        if (probe.readThrows) throw new Error(probe.readThrows);
        if (probe.readOverride !== undefined) return probe.readOverride;
        if (!files.has(file)) throw new Error(`missing file ${file}`);
        return files.get(file);
      },
      __roost_fs_write: (file, text) => {
        if (probe.writeThrows) throw new Error(probe.writeThrows);
        if (probe.writeNoop) return;
        files.set(file, text);
      },
      __roost_fs_exists: (file) => {
        if (probe.existsFalse) return false;
        return files.has(file);
      },
      __roost_fs_mkdirp: () => {
        if (probe.mkdirpThrows) throw new Error(probe.mkdirpThrows);
      },
      __roost_store_get: (key) => (store.has(key) ? store.get(key) : null),
      __roost_store_put: (key, raw) => {
        writeGuard();
        store.set(key, raw);
      },
      __roost_store_remove: (key) => {
        writeGuard();
        store.delete(key);
      },
      __roost_store_flush: () => {
        writeGuard();
        return JSON.stringify({
          ok: true,
          entries: store.size,
          status: status.status,
          degraded: status.degraded,
          readOnly: false,
          updatedAt: 1700000000000,
          path: status.path,
        });
      },
      __roost_store_status: () => JSON.stringify(status),
    },
  };
}

function createShell(harness) {
  const context = vm.createContext({ RoostKernel: createFakeKernel() });
  for (const [name, fn] of Object.entries(harness.bridge)) context[name] = fn;
  vm.runInContext(readFileSync(shellFile, "utf8"), context, { filename: "shell.js" });
  return context.RoostShell;
}

test("shell start roundtrips stored state and verifies probe readback", async () => {
  const harness = createHarness({
    store: {
      boots: "1",
      lastBoot: "{\"at\":1,\"uuid\":\"u1\",\"bootCount\":1}",
      lastStop: "{\"at\":2,\"bootCount\":1}",
      custom: "{\"kept\":true}",
    },
  });
  const shell = createShell(harness);
  const report = JSON.parse(await shell.start());
  assert.equal(report.ok, true);
  assert.equal(report.probe.ok, true);
  assert.equal(report.probe.exists, true);
  assert.equal(report.probe.match, true);
  assert.equal(report.probe.reason, null);
  assert.equal(report.probe.sha256.length, 64);
  assert.equal(report.stateStatus, "ok");
  assert.deepEqual(report.stateIssues, []);
  assert.equal(report.bootCount, 2);
  assert.equal(report.restoredFromPrevious, 1);
  assert.equal(report.previousStop.bootCount, 1);
  assert.equal(report.storage.status, "LOADED");
  assert.equal(report.storage.readOnly, false);
  assert.equal(report.lastFlush.ok, true);
  assert.match(harness.files.get("probe/last-boot.txt"), /^roost-android:2:uuid-\d+:\u2713\n$/);
  assert.equal(harness.store.get("custom"), "{\"kept\":true}");
  assert.equal(harness.store.get("boots"), "2");

  const stopped = JSON.parse(await shell.stop());
  assert.equal(stopped.ok, true);
  assert.equal(stopped.activeEffects, 0);
  assert.equal(stopped.fiberState, "DISPOSED");
});

test("shell start on empty store initializes defaults", async () => {
  const harness = createHarness();
  const shell = createShell(harness);
  const report = JSON.parse(await shell.start());
  assert.equal(report.ok, true);
  assert.equal(report.stateStatus, "ok");
  assert.deepEqual(report.stateIssues, []);
  assert.equal(report.bootCount, 1);
  assert.equal(report.restoredFromPrevious, 0);
  assert.equal(report.previousStop, null);
  assert.equal(report.lastFlush.ok, true);
  assert.equal(harness.store.get("boots"), "1");
  assert.equal(JSON.parse(harness.store.get("lastBoot")).bootCount, 1);
  await shell.stop();
});

test("shell start resets only the invalid nested key and keeps valid entries", async () => {
  const harness = createHarness({
    store: { boots: "3", lastStop: "{\"at\":1,\"bootCount\":-1}" },
  });
  const shell = createShell(harness);
  const report = JSON.parse(await shell.start());
  assert.equal(report.ok, true);
  assert.equal(report.stateStatus, "corrupt");
  assert.deepEqual(report.stateIssues, ["lastStop"]);
  assert.equal(report.restoredFromPrevious, 3);
  assert.equal(report.bootCount, 4);
  assert.equal(report.previousStop, null);
  assert.ok(report.events.includes("state:reset:lastStop"));
  assert.equal(harness.store.get("boots"), "4");
  await shell.stop();
});

test("shell stop is idempotent after a successful start", async () => {
  const harness = createHarness();
  const shell = createShell(harness);
  await shell.start();
  const first = JSON.parse(await shell.stop());
  assert.equal(first.ok, true);
  const second = JSON.parse(await shell.stop());
  assert.deepEqual(second, { ok: true, alreadyStopped: true });
});

const PROBE_FAILURE_CASES = [
  {
    name: "written file is missing",
    probe: { existsFalse: true },
    expected: { exists: false, match: false, reason: "probe file missing after write" },
  },
  {
    name: "written bytes do not persist",
    probe: { writeNoop: true },
    expected: { exists: false, match: false, reason: "probe file missing after write" },
  },
  {
    name: "content mismatch",
    probe: { readOverride: "tampered" },
    expected: { exists: true, match: false, reason: "probe content mismatch" },
  },
  {
    name: "write throws",
    probe: { writeThrows: "disk full" },
    expected: { exists: false, match: false, reasonPattern: /probe failed: disk full/ },
  },
];

for (const failureCase of PROBE_FAILURE_CASES) {
  test(`shell probe reports failure when ${failureCase.name}`, async () => {
    const harness = createHarness({ probe: failureCase.probe });
    const shell = createShell(harness);
    const report = JSON.parse(await shell.start());
    assert.equal(report.ok, false);
    assert.equal(report.probe.ok, false);
    assert.equal(report.probe.match, failureCase.expected.match);
    if (failureCase.expected.exists !== undefined) {
      assert.equal(report.probe.exists, failureCase.expected.exists);
    }
    if (failureCase.expected.reasonPattern) {
      assert.match(report.probe.reason, failureCase.expected.reasonPattern);
    } else {
      assert.equal(report.probe.reason, failureCase.expected.reason);
    }
    assert.ok(report.events.includes("probe:failed"));
    await shell.stop();
  });
}

test("shell start classifies invalid nested JSON as corrupt and resets defaults", async () => {
  const harness = createHarness({
    store: {
      boots: "not-json",
      lastBoot: "{broken",
      lastStop: "\"not-an-object\"",
    },
  });
  const shell = createShell(harness);
  const report = JSON.parse(await shell.start());
  assert.equal(report.ok, true);
  assert.equal(report.stateStatus, "corrupt");
  assert.deepEqual(report.stateIssues, ["boots", "lastBoot", "lastStop"]);
  assert.equal(report.bootCount, 1);
  assert.equal(report.restoredFromPrevious, 0);
  assert.equal(report.previousStop, null);
  assert.ok(report.events.includes("state:reset:boots"));
  assert.ok(report.events.includes("state:reset:lastBoot"));
  assert.ok(report.events.includes("state:reset:lastStop"));
  assert.ok(report.events.includes("boot:1"));
  assert.equal(harness.store.get("boots"), "1");
  assert.equal(JSON.parse(harness.store.get("lastBoot")).bootCount, 1);
  await shell.stop();
});

test("shell start classifies wrong nested field types as corrupt", async () => {
  const harness = createHarness({
    store: {
      boots: "\"abc\"",
      lastBoot: "{\"at\":1}",
      lastStop: "{\"at\":1,\"bootCount\":-1}",
    },
  });
  const shell = createShell(harness);
  const report = JSON.parse(await shell.start());
  assert.equal(report.ok, true);
  assert.equal(report.stateStatus, "corrupt");
  assert.deepEqual(report.stateIssues, ["boots", "lastBoot", "lastStop"]);
  assert.equal(report.bootCount, 1);
  await shell.stop();
});

test("shell tolerates read-only store and reports write failure without claiming success", async () => {
  const harness = createHarness({
    readOnly: true,
    status: {
      status: "FUTURE_VERSION",
      degraded: true,
      readOnly: true,
      reason: "unsupported future version 2 > 1",
    },
  });
  const shell = createShell(harness);
  const report = JSON.parse(await shell.start());
  assert.equal(report.ok, true);
  assert.equal(report.probe.ok, true);
  assert.equal(report.storage.status, "FUTURE_VERSION");
  assert.equal(report.storage.readOnly, true);
  assert.equal(report.lastFlush.ok, false);
  assert.match(report.lastFlush.error, /read-only/);
  assert.equal(report.bootCount, 0);
  assert.ok(report.events.includes("storage:write-failed"));
  assert.equal(harness.store.size, 0);
  assert.ok(harness.logs.some((line) => line.startsWith("warn: shell: storage write failed")));

  const stopped = JSON.parse(await shell.stop());
  assert.equal(stopped.ok, true);
  assert.ok(stopped.cleanups.includes("apply:cleanup"));
  assert.ok(stopped.events.some((event) => event.startsWith("cleanup:error:")));
  assert.equal(harness.store.size, 0);
});
