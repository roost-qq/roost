// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readLock, runDepsCli, runModulePinCli, writeLock } from "../src/deps.ts";
import { runCli } from "../src/cli.ts";

const here = dirname(fileURLToPath(import.meta.url));
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;
const cliScript = join(here, "..", "src", "cli.ts");
const DAY = 86400000;

function captureIo(fn) {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => ((out += String(chunk)), true);
  process.stderr.write = (chunk) => ((err += String(chunk)), true);
  try {
    return { code: fn(), out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "roost-deps-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withEnv(name, value, fn) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

function writeFixture(dir, lock) {
  writeFileSync(join(dir, "roost.lock.json"), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}

function baseLock(overrides = {}) {
  return {
    explicit: ["pack-echo"],
    pinned: [],
    edges: [{ from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" }],
    installed: [],
    ...overrides,
  };
}

function orphanLock() {
  return baseLock({
    pinned: ["pinned-mod"],
    edges: [
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
      { from: "ghost", to: "orphan-a", range: "*" },
      { from: "ghost", to: "orphan-b", range: "*" },
      { from: "ghost", to: "pinned-mod", range: "*" },
    ],
  });
}

function runRoost(args, env = {}) {
  return spawnSync(process.execPath, ["--import", loader, cliScript, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("runDepsCli why prints json and text chains and reports missing references", () => {
  withTempDir((dir) => {
    writeFixture(dir, baseLock());

    const json = captureIo(() => runDepsCli({ sub: "why", arg: "adapter-qq-official", json: true, dataDir: dir }));
    assert.equal(json.code, 0);
    assert.deepEqual(JSON.parse(json.out), {
      ok: true,
      name: "adapter-qq-official",
      chain: ["pack-echo", "adapter-qq-official"],
    });

    const text = captureIo(() => runDepsCli({ sub: "why", arg: "adapter-qq-official", dataDir: dir }));
    assert.equal(text.code, 0);
    assert.equal(text.out, "pack-echo -> adapter-qq-official\n");

    const explicit = captureIo(() => runDepsCli({ sub: "why", arg: "pack-echo", json: true, dataDir: dir }));
    assert.equal(explicit.code, 0);
    assert.deepEqual(JSON.parse(explicit.out).chain, ["pack-echo"]);

    const missingRef = captureIo(() => runDepsCli({ sub: "why", arg: "not-there", json: true, dataDir: dir }));
    assert.equal(missingRef.code, 1);
    assert.equal(JSON.parse(missingRef.err).error.code, "ROOST-E-CLI-007");

    const missingName = captureIo(() => runDepsCli({ sub: "why", dataDir: dir }));
    assert.equal(missingName.code, 1);
    assert.match(missingName.err, /requires a module name/);

    const unknown = captureIo(() => runDepsCli({ sub: "bogus", json: true, dataDir: dir }));
    assert.equal(unknown.code, 2);
    assert.equal(JSON.parse(unknown.err).error.code, "ROOST-E-CLI-007");
  });
});

test("runDepsCli autoremove dry-run leaves the lock file untouched and force prunes orphans", () => {
  withTempDir((dir) => {
    writeFixture(dir, orphanLock());
    const before = readFileSync(join(dir, "roost.lock.json"), "utf8");

    const dryJson = captureIo(() => runDepsCli({ sub: "autoremove", json: true, dataDir: dir }));
    assert.equal(dryJson.code, 0);
    const dryReport = JSON.parse(dryJson.out);
    assert.equal(dryReport.dryRun, true);
    assert.deepEqual(dryReport.remove, ["orphan-a", "orphan-b"]);
    assert.ok(dryReport.keep.includes("pack-echo"));
    assert.ok(dryReport.keep.includes("pinned-mod"));
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);

    const dryText = captureIo(() => runDepsCli({ sub: "autoremove", dataDir: dir }));
    assert.equal(dryText.code, 0);
    assert.match(dryText.out, /^remove orphan-a$/m);
    assert.match(dryText.out, /^keep pack-echo$/m);
    assert.match(dryText.out, /2 module\(s\) would be removed/);

    const forceDry = captureIo(() =>
      runDepsCli({ sub: "autoremove", force: true, dryRun: true, json: true, dataDir: dir }),
    );
    assert.equal(forceDry.code, 0);
    assert.equal(JSON.parse(forceDry.out).dryRun, true);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);

    const forced = captureIo(() => runDepsCli({ sub: "autoremove", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    assert.equal(JSON.parse(forced.out).dryRun, false);
    const updated = readLock(dir);
    assert.deepEqual(updated.explicit, ["pack-echo"]);
    assert.deepEqual(updated.pinned, ["pinned-mod"]);
    assert.deepEqual(updated.edges, [
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
      { from: "ghost", to: "pinned-mod", range: "*" },
    ]);

    const cleanBefore = readFileSync(join(dir, "roost.lock.json"), "utf8");
    const clean = captureIo(() => runDepsCli({ sub: "autoremove", force: true, dataDir: dir }));
    assert.equal(clean.code, 0);
    assert.match(clean.out, /no orphaned modules/);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), cleanBefore);
  });
});

test("runDepsCli cleanup plans expired entries and removes them with force", () => {
  withTempDir((dir) => {
    const now = Date.now();
    writeFixture(
      dir,
      baseLock({
        explicit: ["in-use-old"],
        edges: [],
        installed: [
          { name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY },
          { name: "old-b", version: "0.2.0", createdAt: now - 40 * DAY },
          { name: "fresh", version: "0.3.0", createdAt: now - 1 * DAY },
          { name: "in-use-old", version: "0.4.0", createdAt: now - 40 * DAY },
        ],
      }),
    );
    const before = readFileSync(join(dir, "roost.lock.json"), "utf8");

    const dryJson = captureIo(() => runDepsCli({ sub: "cleanup", json: true, dataDir: dir }));
    assert.equal(dryJson.code, 0);
    const dryReport = JSON.parse(dryJson.out);
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.retentionDays, 30);
    assert.deepEqual(dryReport.remove, [
      { name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY },
      { name: "old-b", version: "0.2.0", createdAt: now - 40 * DAY },
    ]);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);

    const dryText = captureIo(() => runDepsCli({ sub: "cleanup", dataDir: dir }));
    assert.equal(dryText.code, 0);
    assert.match(dryText.out, /^remove old-a@0\.1\.0$/m);
    assert.match(dryText.out, /2 installed entry\(ies\) would be removed/);

    const longRetention = captureIo(() =>
      runDepsCli({ sub: "cleanup", retentionDays: 60, dataDir: dir }),
    );
    assert.equal(longRetention.code, 0);
    assert.match(longRetention.out, /no expired installed entries/);

    const badRetention = captureIo(() =>
      runDepsCli({ sub: "cleanup", retentionDays: Number.NaN, json: true, dataDir: dir }),
    );
    assert.equal(badRetention.code, 1);
    assert.equal(JSON.parse(badRetention.err).error.code, "ROOST-E-CLI-007");

    const negativeRetention = captureIo(() =>
      runDepsCli({ sub: "cleanup", retentionDays: -1, dataDir: dir }),
    );
    assert.equal(negativeRetention.code, 1);
    assert.match(negativeRetention.err, /invalid --retention-days/);

    const forced = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    assert.equal(JSON.parse(forced.out).dryRun, false);
    assert.deepEqual(
      readLock(dir).installed.map((entry) => entry.name),
      ["fresh", "in-use-old"],
    );

    const forcedAgain = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forcedAgain.code, 0);
    assert.deepEqual(JSON.parse(forcedAgain.out).remove, []);
  });
});

test("runModulePinCli pins and unpins names declaratively and protects pinned modules", () => {
  withTempDir((dir) => {
    writeFixture(dir, baseLock());

    const pinned = captureIo(() => runModulePinCli({ action: "pin", name: "zzz-unknown", json: true, dataDir: dir }));
    assert.equal(pinned.code, 0);
    assert.deepEqual(JSON.parse(pinned.out), {
      ok: true,
      action: "pin",
      name: "zzz-unknown",
      pinned: ["zzz-unknown"],
    });

    const pinnedText = captureIo(() => runModulePinCli({ action: "pin", name: "adapter-qq-official", dataDir: dir }));
    assert.equal(pinnedText.code, 0);
    assert.equal(pinnedText.out, "pinned adapter-qq-official\n");
    assert.deepEqual(readLock(dir).pinned, ["adapter-qq-official", "zzz-unknown"]);

    const duplicate = captureIo(() => runModulePinCli({ action: "pin", name: "adapter-qq-official", dataDir: dir }));
    assert.equal(duplicate.code, 0);
    assert.deepEqual(readLock(dir).pinned, ["adapter-qq-official", "zzz-unknown"]);

    const unpinned = captureIo(() => runModulePinCli({ action: "unpin", name: "zzz-unknown", json: true, dataDir: dir }));
    assert.equal(unpinned.code, 0);
    assert.deepEqual(JSON.parse(unpinned.out).pinned, ["adapter-qq-official"]);

    const unpinnedMissing = captureIo(() => runModulePinCli({ action: "unpin", name: "absent", dataDir: dir }));
    assert.equal(unpinnedMissing.code, 0);
    assert.equal(unpinnedMissing.out, "unpinned absent\n");

    const missingName = captureIo(() => runModulePinCli({ action: "pin", json: true, dataDir: dir }));
    assert.equal(missingName.code, 1);
    assert.equal(JSON.parse(missingName.err).error.code, "ROOST-E-CLI-007");

    writeFixture(
      dir,
      baseLock({
        pinned: ["orphan-a"],
        edges: [{ from: "ghost", to: "orphan-a", range: "*" }],
      }),
    );
    const protectedPlan = captureIo(() => runDepsCli({ sub: "autoremove", json: true, dataDir: dir }));
    assert.equal(protectedPlan.code, 0);
    assert.deepEqual(JSON.parse(protectedPlan.out).remove, []);
  });
});

test("lock file helpers handle missing, partial, malformed and unwritable locations", () => {
  withTempDir((dir) => {
    assert.deepEqual(readLock(join(dir, "missing")), { explicit: [], pinned: [], edges: [], installed: [] });

    const target = join(dir, "nested");
    writeLock(target, baseLock());
    assert.deepEqual(readLock(target), baseLock());

    writeFileSync(join(dir, "roost.lock.json"), "{}", "utf8");
    assert.deepEqual(readLock(dir), { explicit: [], pinned: [], edges: [], installed: [] });

    writeFileSync(join(dir, "roost.lock.json"), "null", "utf8");
    assert.deepEqual(readLock(dir), { explicit: [], pinned: [], edges: [], installed: [] });

    writeFileSync(join(dir, "roost.lock.json"), "{not json", "utf8");
    const malformedJson = captureIo(() => runDepsCli({ sub: "why", arg: "x", json: true, dataDir: dir }));
    assert.equal(malformedJson.code, 2);
    assert.equal(JSON.parse(malformedJson.err).error.code, "ROOST-E-CLI-008");
    const malformedText = captureIo(() => runDepsCli({ sub: "why", arg: "x", dataDir: dir }));
    assert.equal(malformedText.code, 2);
    assert.match(malformedText.err, /cannot read lock file/);

    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory", "utf8");
    const writeFailure = captureIo(() =>
      runModulePinCli({ action: "pin", name: "x", json: true, dataDir: blocker }),
    );
    assert.equal(writeFailure.code, 2);
    assert.equal(JSON.parse(writeFailure.err).error.code, "ROOST-E-CLI-008");
  });
});

test("runDepsCli and runModulePinCli resolve the data directory from env and cwd defaults", () => {
  withTempDir((dir) => {
    writeFixture(dir, baseLock());
    const fromEnv = withEnv("ROOST_DATA_DIR", dir, () =>
      captureIo(() => runDepsCli({ sub: "why", arg: "adapter-qq-official", json: true })),
    );
    assert.equal(fromEnv.code, 0);
    assert.deepEqual(JSON.parse(fromEnv.out).chain, ["pack-echo", "adapter-qq-official"]);

    const cwd = join(dir, "work");
    const fromDefault = withEnv("ROOST_DATA_DIR", undefined, () =>
      captureIo(() => runDepsCli({ sub: "autoremove", cwd, json: true })),
    );
    assert.equal(fromDefault.code, 0);
    assert.equal(existsSync(join(cwd, ".roost-data", "roost.lock.json")), false);

    const pinDefault = withEnv("ROOST_DATA_DIR", undefined, () =>
      captureIo(() => runModulePinCli({ action: "pin", name: "pack-echo", cwd })),
    );
    assert.equal(pinDefault.code, 0);
    assert.ok(existsSync(join(cwd, ".roost-data", "roost.lock.json")));

    writeLock(join(cwd, "custom-data"), baseLock());
    const relativeDir = captureIo(() =>
      runDepsCli({ sub: "why", arg: "pack-echo", dataDir: "custom-data", cwd, json: true }),
    );
    assert.equal(relativeDir.code, 0);
    assert.deepEqual(JSON.parse(relativeDir.out).chain, ["pack-echo"]);
  });
});

test("runCli dispatches deps and module pin subcommands in-process", () => {
  withTempDir((dir) => {
    writeFixture(dir, orphanLock());
    withEnv("ROOST_DATA_DIR", dir, () => {
      const why = captureIo(() => runCli(["deps", "why", "adapter-qq-official", "--json"]));
      assert.equal(why.code, 0);
      assert.deepEqual(JSON.parse(why.out).chain, ["pack-echo", "adapter-qq-official"]);

      const dry = captureIo(() => runCli(["deps", "autoremove", "--json"]));
      assert.equal(dry.code, 0);
      assert.equal(JSON.parse(dry.out).dryRun, true);

      const pin = captureIo(() => runCli(["module", "pin", "pack-echo", "--json"]));
      assert.equal(pin.code, 0);
      assert.deepEqual(JSON.parse(pin.out).pinned, ["pack-echo", "pinned-mod"]);

      const unpin = captureIo(() => runCli(["module", "unpin", "pack-echo", "--json"]));
      assert.equal(unpin.code, 0);
      assert.deepEqual(JSON.parse(unpin.out).pinned, ["pinned-mod"]);

      const cleanup = captureIo(() => runCli(["deps", "cleanup", "--retention-days", "30", "--json"]));
      assert.equal(cleanup.code, 0);
      assert.equal(JSON.parse(cleanup.out).retentionDays, 30);

      const badRetention = captureIo(() => runCli(["deps", "cleanup", "--retention-days", "abc"]));
      assert.equal(badRetention.code, 1);
      assert.match(badRetention.err, /invalid --retention-days/);

      const badDeps = captureIo(() => runCli(["deps", "bogus", "--json"]));
      assert.equal(badDeps.code, 2);
      assert.equal(JSON.parse(badDeps.err).error.code, "ROOST-E-CLI-007");

      const badModule = captureIo(() => runCli(["module", "bogus", "--json"]));
      assert.equal(badModule.code, 2);
      assert.equal(JSON.parse(badModule.err).error.code, "ROOST-E-CLI-001");

      const help = captureIo(() => runCli(["help"]));
      assert.equal(help.code, 0);
      assert.match(help.out, /deps why <name>/);
      assert.match(help.out, /module pin <name>/);
    });
  });
});

test("roost deps why prints the reference chain from a lock file", () => {
  withTempDir((dir) => {
    writeFixture(dir, baseLock());
    const res = runRoost(["deps", "why", "adapter-qq-official", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, true);
    assert.deepEqual(out.chain, ["pack-echo", "adapter-qq-official"]);
  });
});

test("roost deps why exits 1 with ROOST-E-CLI-007 when nothing references the module", () => {
  withTempDir((dir) => {
    writeFixture(dir, baseLock());
    const res = runRoost(["deps", "why", "no-such", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(res.status, 1);
    const err = JSON.parse(res.stderr);
    assert.equal(err.ok, false);
    assert.equal(err.error.code, "ROOST-E-CLI-007");
  });
});

test("roost deps autoremove --dry-run reports orphans without touching the lock file", () => {
  withTempDir((dir) => {
    writeFixture(dir, orphanLock());
    const before = readFileSync(join(dir, "roost.lock.json"), "utf8");
    const res = runRoost(["deps", "autoremove", "--dry-run", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.remove, ["orphan-a", "orphan-b"]);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);
  });
});

test("roost deps autoremove --force removes orphans while keeping explicit and pinned modules", () => {
  withTempDir((dir) => {
    writeFixture(dir, orphanLock());
    const res = runRoost(["deps", "autoremove", "--force", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(res.status, 0);
    assert.deepEqual(JSON.parse(res.stdout).remove, ["orphan-a", "orphan-b"]);
    const lock = readLock(dir);
    assert.deepEqual(lock.explicit, ["pack-echo"]);
    assert.deepEqual(lock.pinned, ["pinned-mod"]);
    assert.deepEqual(lock.edges.map((edge) => edge.to), ["adapter-qq-official", "pinned-mod"]);
  });
});

test("roost module pin protects a module from autoremove", () => {
  withTempDir((dir) => {
    writeFixture(dir, orphanLock());
    const pin = runRoost(["module", "pin", "orphan-a", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(pin.status, 0);
    assert.deepEqual(JSON.parse(pin.stdout).pinned, ["orphan-a", "pinned-mod"]);

    const res = runRoost(["deps", "autoremove", "--force", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.remove, ["orphan-b"]);
    assert.ok(readLock(dir).edges.some((edge) => edge.to === "orphan-a"));
  });
});

test("roost deps cleanup --dry-run lists expired installed entries", () => {
  withTempDir((dir) => {
    const now = Date.now();
    writeFixture(
      dir,
      baseLock({
        installed: [
          { name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY },
          { name: "fresh", version: "0.2.0", createdAt: now - 1 * DAY },
        ],
      }),
    );
    const before = readFileSync(join(dir, "roost.lock.json"), "utf8");
    const res = runRoost(["deps", "cleanup", "--dry-run", "--json"], { ROOST_DATA_DIR: dir });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(out.dryRun, true);
    assert.deepEqual(out.remove, [{ name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY }]);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);
  });
});

test("autoremove --force filters edges on both endpoints of removed nodes", () => {
  withTempDir((dir) => {
    writeFixture(
      dir,
      baseLock({
        pinned: ["pinned-mod"],
        edges: [
          { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
          { from: "ghost", to: "orphan-a", range: "*" },
          { from: "orphan-a", to: "pinned-mod", range: "*" },
        ],
      }),
    );
    const forced = captureIo(() => runDepsCli({ sub: "autoremove", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    assert.deepEqual(JSON.parse(forced.out).remove, ["orphan-a"]);
    const lock = readLock(dir);
    assert.deepEqual(lock.edges, [{ from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" }]);
    assert.ok(!lock.edges.some((edge) => edge.from === "orphan-a" || edge.to === "orphan-a"));
  });
});

test("cleanup --force removes exactly the previewed entries and keeps records without createdAt", () => {
  withTempDir((dir) => {
    const now = Date.now();
    const lock = {
      ...baseLock({
        explicit: ["in-use"],
        edges: [],
        installed: [
          { name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY, source: "registry" },
          { name: "missing-created", version: "0.2.0", source: "local" },
          { name: "fresh", version: "0.3.0", createdAt: now - DAY },
        ],
      }),
      lockVersion: 2,
      unknownTop: { keep: ["me"] },
    };
    writeFixture(dir, lock);

    const preview = captureIo(() => runDepsCli({ sub: "cleanup", json: true, dataDir: dir }));
    assert.equal(preview.code, 0);
    const previewRemove = JSON.parse(preview.out).remove;
    assert.deepEqual(previewRemove, [
      { name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY },
    ]);

    const forced = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    assert.deepEqual(JSON.parse(forced.out).remove, previewRemove);

    const raw = JSON.parse(readFileSync(join(dir, "roost.lock.json"), "utf8"));
    assert.equal(raw.lockVersion, 2);
    assert.deepEqual(raw.unknownTop, { keep: ["me"] });
    assert.deepEqual(
      raw.installed.map((entry) => entry.name),
      ["missing-created", "fresh"],
    );
    assert.equal(raw.installed[0].source, "local");
    assert.equal(raw.installed[0].createdAt, undefined);
  });
});

test("autoremove --force round-trips unknown lock, edge and entry fields", () => {
  withTempDir((dir) => {
    writeFixture(
      dir,
      {
        ...baseLock({
          edges: [
            { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0", note: "keep-edge" },
            { from: "ghost", to: "orphan-a", range: "*", note: "drop-edge" },
          ],
        }),
        schemaVersion: 3,
        custom: { nested: true },
      },
    );
    const forced = captureIo(() => runDepsCli({ sub: "autoremove", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    const raw = JSON.parse(readFileSync(join(dir, "roost.lock.json"), "utf8"));
    assert.equal(raw.schemaVersion, 3);
    assert.deepEqual(raw.custom, { nested: true });
    assert.deepEqual(raw.edges, [
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0", note: "keep-edge" },
    ]);
  });
});

test("cleanup --force refuses malformed lock entries before writing", () => {
  withTempDir((dir) => {
    const now = Date.now();
    writeFixture(
      dir,
      baseLock({
        installed: [
          { name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY },
          { name: "bad-entry", version: "0.2.0", createdAt: "yesterday" },
        ],
      }),
    );
    const before = readFileSync(join(dir, "roost.lock.json"), "utf8");
    const forced = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 2);
    assert.equal(JSON.parse(forced.err).error.code, "ROOST-E-CLI-008");
    assert.match(JSON.parse(forced.err).error.message, /invalid createdAt/);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);
  });
});

test("cleanup keeps records missing createdAt when only those entries exist", () => {
  withTempDir((dir) => {
    writeFixture(
      dir,
      baseLock({
        installed: [{ name: "missing-created", version: "0.2.0", extra: "kept" }],
      }),
    );
    const before = readFileSync(join(dir, "roost.lock.json"), "utf8");
    const forced = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    assert.deepEqual(JSON.parse(forced.out).remove, []);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), before);
    assert.equal(readLock(dir).installed[0].extra, "kept");
  });
});

test("cleanup --force removes the expired record when duplicate name@version entries put the fresh one first", () => {
  withTempDir((dir) => {
    const now = Date.now();
    const expiredCreatedAt = now - 40 * DAY;
    const freshCreatedAt = now - 1 * DAY;
    writeFixture(
      dir,
      baseLock({
        installed: [
          { name: "dup", version: "1.0.0", createdAt: freshCreatedAt, source: "newest" },
          { name: "dup", version: "1.0.0", createdAt: expiredCreatedAt, source: "oldest" },
        ],
      }),
    );

    const preview = captureIo(() => runDepsCli({ sub: "cleanup", json: true, dataDir: dir }));
    assert.equal(preview.code, 0);
    assert.deepEqual(JSON.parse(preview.out).remove, [
      { name: "dup", version: "1.0.0", createdAt: expiredCreatedAt },
    ]);

    const forced = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    const raw = JSON.parse(readFileSync(join(dir, "roost.lock.json"), "utf8"));
    assert.deepEqual(raw.installed, [
      { name: "dup", version: "1.0.0", createdAt: freshCreatedAt, source: "newest" },
    ]);
    assert.deepEqual(raw.explicit, ["pack-echo"]);
    assert.deepEqual(raw.pinned, []);
  });
});

test("cleanup and pin refuse to write when the raw lock file has corrupted array fields", () => {
  withTempDir((dir) => {
    const now = Date.now();
    const corruptPinned = JSON.stringify(
      {
        explicit: ["pack-echo"],
        pinned: { "pinned-mod": true },
        edges: [{ from: "ghost", to: "orphan-a", range: "*" }],
        installed: [{ name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY }],
      },
      null,
      2,
    ) + "\n";
    writeFileSync(join(dir, "roost.lock.json"), corruptPinned, "utf8");

    const cleanup = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(cleanup.code, 2);
    assert.equal(JSON.parse(cleanup.err).error.code, "ROOST-E-CLI-008");
    assert.match(JSON.parse(cleanup.err).error.message, /refusing to write lock file: lock field "pinned" must be an array/);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), corruptPinned);

    const pin = captureIo(() => runModulePinCli({ action: "pin", name: "extra", json: true, dataDir: dir }));
    assert.equal(pin.code, 2);
    assert.equal(JSON.parse(pin.err).error.code, "ROOST-E-CLI-008");
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), corruptPinned);
    assert.equal(JSON.parse(corruptPinned).pinned["pinned-mod"], true, "original pinned object survives byte-identical");

    const autoremove = captureIo(() => runDepsCli({ sub: "autoremove", force: true, json: true, dataDir: dir }));
    assert.equal(autoremove.code, 2);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), corruptPinned);
  });
});

test("writes fail closed for other corrupted array fields while reads keep working", () => {
  withTempDir((dir) => {
    const corruptExplicit = JSON.stringify(
      { explicit: "pack-echo", pinned: [], edges: [], installed: [] },
      null,
      2,
    ) + "\n";
    writeFileSync(join(dir, "roost.lock.json"), corruptExplicit, "utf8");

    const why = captureIo(() => runDepsCli({ sub: "why", arg: "pack-echo", json: true, dataDir: dir }));
    assert.equal(why.code, 1, "reads still work on normalized data but nothing references the module");

    const pin = captureIo(() => runModulePinCli({ action: "pin", name: "x", json: true, dataDir: dir }));
    assert.equal(pin.code, 2);
    assert.match(JSON.parse(pin.err).error.message, /lock field "explicit" must be an array/);
    assert.equal(readFileSync(join(dir, "roost.lock.json"), "utf8"), corruptExplicit);
  });
});

test("cleanup --force preserves a healthy pinned array and unrelated lock fields", () => {
  withTempDir((dir) => {
    const now = Date.now();
    writeFixture(
      dir,
      baseLock({
        pinned: ["pinned-mod", "another"],
        installed: [{ name: "old-a", version: "0.1.0", createdAt: now - 40 * DAY }],
      }),
    );
    const forced = captureIo(() => runDepsCli({ sub: "cleanup", force: true, json: true, dataDir: dir }));
    assert.equal(forced.code, 0);
    const raw = JSON.parse(readFileSync(join(dir, "roost.lock.json"), "utf8"));
    assert.deepEqual(raw.pinned, ["pinned-mod", "another"]);
    assert.deepEqual(raw.explicit, ["pack-echo"]);
    assert.deepEqual(raw.edges, [{ from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" }]);
  });
});
