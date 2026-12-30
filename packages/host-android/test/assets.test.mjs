// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const assetsDir = join(packageRoot, "android", "app", "src", "main", "assets", "roost");

const BRIDGE_FUNCTIONS = [
  "__roost_arch",
  "__roost_data_dir",
  "__roost_now",
  "__roost_uuid",
  "__roost_sha256",
  "__roost_log",
  "__roost_fs_read",
  "__roost_fs_write",
  "__roost_fs_exists",
  "__roost_fs_mkdirp",
  "__roost_store_get",
  "__roost_store_put",
  "__roost_store_remove",
  "__roost_store_flush",
  "__roost_store_status",
];

test("shell.js parses, carries SPDX header and uses LF endings", () => {
  const raw = readFileSync(join(assetsDir, "shell.js"), "utf8");
  assert.equal(raw.includes("\r"), false);
  assert.match(raw.split("\n")[0], /SPDX-License-Identifier: MPL-2\.0/);
  assert.doesNotThrow(() => new vm.Script(raw, { filename: "shell.js" }));
});

test("shell.js only calls declared bridge functions and no Node APIs", () => {
  const source = readFileSync(join(assetsDir, "shell.js"), "utf8");
  const referenced = new Set(source.match(/__roost_[a-z0-9_]+/g) ?? []);
  assert.deepEqual([...referenced].sort(), [...BRIDGE_FUNCTIONS].sort());
  assert.equal(/\brequire\s*\(/.test(source), false);
  assert.equal(/\bprocess\s*\./.test(source), false);
  assert.equal(/["']node:/.test(source), false);
  assert.match(source, /global\.RoostShell/);
});
