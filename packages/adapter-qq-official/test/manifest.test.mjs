// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as adapter from "../dist/index.js";
import { validateManifest } from "@roost/sdk";

const manifestUrl = new URL("../manifest.json", import.meta.url);

test("manifest passes validateManifest and declares adapter metadata", () => {
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8"));
  const result = validateManifest(manifest);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(manifest.name, "adapter-qq-official");
  assert.equal(manifest.kind, "adapter");
  assert.equal(manifest.version, "0.1.0");
  assert.equal(manifest.license, "MPL-2.0");
  assert.deepEqual(manifest.provides, ["adapter@1", "platform:qq-official"]);
  assert.deepEqual(manifest.platforms, ["node", "dsh"]);
  assert.deepEqual(manifest.permissions, ["net"]);
  assert.equal(manifest.isolation, "in-process");
});

test("package exports the public API with no default export", () => {
  assert.equal(typeof adapter.createQQOfficialSpec, "function");
  assert.equal(typeof adapter.qqOfficialModule, "object");
  assert.equal(adapter.qqOfficialModule.name, "adapter-qq-official");
  assert.equal(typeof adapter.toQQPayload, "function");
  assert.equal(typeof adapter.normalizeDispatch, "function");
  assert.equal(typeof adapter.AccessTokenProvider, "function");
  assert.equal(typeof adapter.QQOpenApi, "function");
  assert.equal(typeof adapter.QQGateway, "function");
  assert.equal(typeof adapter.QQ_OFFICIAL_CAPABILITIES, "object");
  assert.equal(adapter.default, undefined);
});
