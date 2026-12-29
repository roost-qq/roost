// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { satisfies, resolveVersion, contentHash, storePath } from "../dist/index.js";

test("caret and tilde ranges", () => {
  assert.equal(satisfies("1.5.1", "^1.1.0"), true);
  assert.equal(satisfies("2.0.0", "^1.1.0"), false);
  assert.equal(satisfies("1.2.9", "~1.2.0"), true);
  assert.equal(satisfies("1.3.0", "~1.2.0"), false);
});

test("constraints without intersection do not resolve silently", () => {
  const versions = ["1.2.9", "1.5.1", "1.9.0"];
  assert.equal(resolveVersion(["~1.2.0", "^1.5.0"], versions), null);
  assert.equal(resolveVersion(["^1.1.0", "^1.5.0"], versions), "1.9.0");
  assert.equal(resolveVersion(["^1.0.0", "~1.2.0"], versions), "1.2.9");
});

test("content hashing is deterministic and store paths are content-addressed", () => {
  const a = contentHash("roost");
  const b = contentHash("roost");
  assert.equal(a, b);
  assert.equal(a.length, 64);
  assert.notEqual(a, contentHash("roost "));
  assert.ok(storePath("/store", "memory-sqlite", "0.1.0", a).endsWith(`memory-sqlite@0.1.0/${a}`.replace("/", "/")));
});
