// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeHost } from "../dist/index.js";

test("host fs is confined to the data directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "roost-host-"));
  try {
    const host = createNodeHost({ dataDir: dir });
    await host.fs.writeText("state/a.txt", "hello");
    assert.equal(await host.fs.readText("state/a.txt"), "hello");
    assert.equal(await host.fs.exists("state/a.txt"), true);
    await assert.rejects(() => host.fs.readText("../escape.txt"), /escapes data directory/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("host sha256 and ids are deterministic/unique", () => {
  const host = createNodeHost({ dataDir: join(tmpdir(), "roost-host-unused") });
  assert.equal(host.sha256("roost").length, 64);
  assert.equal(host.sha256("roost"), host.sha256("roost"));
  assert.notEqual(host.uuid(), host.uuid());
  assert.equal(typeof host.now(), "number");
});
