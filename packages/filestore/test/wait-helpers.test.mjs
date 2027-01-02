// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { pollUntil, sleep, WAIT_LIMITS } from "./helpers.mjs";

test("pollUntil resolves true once the condition becomes observable", async () => {
  let ready = false;
  setTimeout(() => { ready = true; }, 15);
  assert.equal(await pollUntil(() => ready, 1000), true);
});

test("pollUntil returns false within the bounded timeout when the condition never holds", async () => {
  const start = Date.now();
  assert.equal(await pollUntil(() => false, 40), false);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 30, `must wait at least the timeout (got ${elapsed}ms)`);
  assert.ok(elapsed < 1000, `must stay bounded (got ${elapsed}ms)`);
});

test("wait limits stay below the node:test 20s timeout and strictly above pre-fix thresholds", async () => {
  const entries = [
    ["pollTimeoutMs", 3000],
    ["disposeTimeoutMs", 4000],
    ["streamReadTimeoutMs", 2000],
  ];
  for (const [key, previous] of entries) {
    const value = WAIT_LIMITS[key];
    assert.equal(Number.isInteger(value), true, `${key} must be an integer`);
    assert.ok(value > previous, `${key} must stay above pre-fix ${previous}ms`);
    assert.ok(value < 20_000, `${key} must stay below the 20s test timeout`);
  }
  assert.equal(await sleep(1).then(() => true), true);
});
