// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runPackCli } from "../src/pack.ts";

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

function validPackFixture(overrides = {}) {
  return {
    id: "pack-custom",
    version: "0.1.0",
    title: "Custom pack",
    modules: [{ name: "custom-name", range: "^1.0.0" }],
    license: "MPL-2.0",
    maintainer: "Roost maintainers",
    sourceUrl: "https://github.com/roost-qq/roost",
    ...overrides,
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const loader = new URL("../../kernel/test/ts-loader.mjs", import.meta.url).href;
const cliScript = join(here, "..", "src", "cli.ts");

function runRoost(args, cwd = root) {
  return spawnSync(process.execPath, ["--import", loader, cliScript, ...args], { encoding: "utf8", cwd });
}

test("roost pack list --json includes pack-echo as valid", () => {
  const res = runRoost(["pack", "list", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  const echo = out.packs.find((entry) => entry.id === "pack-echo");
  assert.ok(echo);
  assert.equal(echo.ok, true);
  assert.equal(echo.version, "0.1.0");
  assert.equal(echo.title, "Echo pack");
  assert.deepEqual(echo.errors, []);
});

test("roost pack inspect pack-echo --json includes module check results", () => {
  const res = runRoost(["pack", "inspect", "pack-echo", "--json"]);
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.id, "pack-echo");
  assert.equal(out.validation.ok, true);
  assert.equal(out.modules.ok, true);
  assert.deepEqual(out.modules.errors, []);
  assert.equal(out.pack.modules[0].name, "adapter-qq-official");
});

test("roost pack inspect with an unknown id exits 1 with a structured error code", () => {
  const res = runRoost(["pack", "inspect", "no-such", "--json"]);
  assert.equal(res.status, 1);
  const err = JSON.parse(res.stderr);
  assert.equal(err.ok, false);
  assert.match(err.error.code, /^ROOST-E-CLI-00\d$/);
  assert.equal(err.error.code, "ROOST-E-CLI-005");
});

test("roost pack list exits 1 when a pack manifest is invalid", () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-pack-"));
  try {
    mkdirSync(join(dir, "pack-bad"));
    writeFileSync(
      join(dir, "pack-bad", "pack.json"),
      JSON.stringify({
        id: "pack-bad",
        version: "0.1.0",
        title: "Bad pack",
        modules: [{ name: "adapter-qq-official", range: "^0.1.0" }],
        license: "MPL-2.0",
        maintainer: "Roost maintainers",
        sourceUrl: "https://github.com/roost-qq/roost",
        entry: "index.js",
      }),
      "utf8",
    );
    const res = runRoost(["pack", "list", "--dir", dir, "--json"]);
    assert.equal(res.status, 1);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.packs[0].id, "pack-bad");
    assert.equal(out.packs[0].ok, false);
    assert.ok(out.packs[0].errors.some((error) => error.includes("pack.entry")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("roost help lists the pack subcommands", () => {
  const res = runRoost(["help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /pack list\s+List feature packs/);
  assert.match(res.stdout, /pack inspect <id>\s+Inspect a feature pack/);
});

test("runPackCli text list and inspect cover invalid JSON and invalid schema entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-pack-io-"));
  try {
    mkdirSync(join(dir, "a-ok"));
    writeFileSync(join(dir, "a-ok", "pack.json"), JSON.stringify(validPackFixture()), "utf8");
    mkdirSync(join(dir, "b-badjson"));
    writeFileSync(join(dir, "b-badjson", "pack.json"), "{not json", "utf8");
    mkdirSync(join(dir, "c-schema"));
    writeFileSync(join(dir, "c-schema", "pack.json"), JSON.stringify({ id: "c-schema", version: "0.1.0" }), "utf8");
    mkdirSync(join(dir, "d-nopack"));
    writeFileSync(join(dir, "note.txt"), "not a dir", "utf8");

    const list = captureIo(() => runPackCli({ sub: "list", dir, cwd: dir, json: false }));
    assert.equal(list.code, 1);
    assert.match(list.out, /^OK pack-custom 0\.1\.0 Custom pack/m);
    assert.match(list.out, /^FAIL /m);
    assert.match(list.out, /cannot parse pack\.json:/);
    assert.match(list.out, /1\/3 packs valid/);

    const inspectSchema = captureIo(() =>
      runPackCli({ sub: "inspect", arg: "c-schema", dir, cwd: dir, json: false }),
    );
    assert.equal(inspectSchema.code, 1);
    assert.match(inspectSchema.out, /pack manifest is invalid; module check skipped/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPackCli reports ROOST-E-CLI-006 when the pack directory cannot be read", () => {
  const dir = mkdtempSync(join(tmpdir(), "roost-pack-missing-"));
  try {
    const missingDir = join(dir, "no-such-dir");
    const listJson = captureIo(() => runPackCli({ sub: "list", dir: missingDir, json: true }));
    assert.equal(listJson.code, 2);
    assert.equal(JSON.parse(listJson.err).error.code, "ROOST-E-CLI-006");

    const inspectPlain = captureIo(() => runPackCli({ sub: "inspect", arg: "x", dir: missingDir, json: false }));
    assert.equal(inspectPlain.code, 2);
    assert.match(inspectPlain.err, /cannot read pack directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPackCli inspect checks available modules, handles bad package.json, and validates args", () => {
  const cwd = mkdtempSync(join(tmpdir(), "roost-pack-cwd-"));
  const dir = join(cwd, "packs");
  try {
    mkdirSync(join(dir, "custom"), { recursive: true });
    writeFileSync(join(dir, "custom", "pack.json"), JSON.stringify(validPackFixture()), "utf8");
    const packagesDir = join(cwd, "packages");
    mkdirSync(join(packagesDir, "pkg-a"), { recursive: true });
    writeFileSync(join(packagesDir, "pkg-a", "package.json"), JSON.stringify({ name: "custom-name", version: "1.2.0" }), "utf8");
    mkdirSync(join(packagesDir, "pkg-b"), { recursive: true });
    writeFileSync(join(packagesDir, "pkg-b", "package.json"), JSON.stringify({ name: "@roost/incomplete" }), "utf8");
    mkdirSync(join(packagesDir, "pkg-bad"), { recursive: true });
    writeFileSync(join(packagesDir, "pkg-bad", "package.json"), "{broken", "utf8");
    mkdirSync(join(packagesDir, "pkg-empty"));

    const okJson = captureIo(() => runPackCli({ sub: "inspect", arg: "pack-custom", cwd, json: true }));
    assert.equal(okJson.code, 0);
    assert.equal(JSON.parse(okJson.out).modules.ok, true);

    const missingArg = captureIo(() => runPackCli({ sub: "inspect", dir, cwd, json: true }));
    assert.equal(missingArg.code, 1);
    assert.match(missingArg.err, /requires a pack id/);

    assert.equal(captureIo(() => runPackCli({ sub: "unknown", dir, cwd })).code, -1);

    const emptyCwd = mkdtempSync(join(tmpdir(), "roost-pack-nopkgs-"));
    try {
      const noAvail = captureIo(() => runPackCli({ sub: "inspect", arg: "pack-custom", dir, cwd: emptyCwd, json: true }));
      assert.equal(noAvail.code, 1);
      assert.match(JSON.parse(noAvail.out).modules.errors[0], /not available/);
    } finally {
      rmSync(emptyCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
