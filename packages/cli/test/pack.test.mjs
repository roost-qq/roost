// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
