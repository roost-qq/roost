// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createVirtualClock } from "../dist/index.js";

test("virtual clock fires timers in due order and advances now", async () => {
  const clock = createVirtualClock(100);
  const order = [];
  clock.setTimeout(() => order.push(["b", clock.now()]), 20);
  clock.setTimeout(() => order.push(["a", clock.now()]), 10);
  assert.equal(clock.pending(), 2);

  await clock.advance(15);
  assert.deepEqual(order, [["a", 110]]);
  assert.equal(clock.now(), 115);
  assert.equal(clock.pending(), 1);

  await clock.advance(5);
  assert.deepEqual(order, [
    ["a", 110],
    ["b", 120],
  ]);
  assert.equal(clock.now(), 120);
  assert.equal(clock.pending(), 0);
});

test("virtual clock runs timers registered inside callbacks and supports clearTimeout", async () => {
  const clock = createVirtualClock(0);
  const fired = [];
  const cancelled = clock.setTimeout(() => fired.push("cancelled"), 5);
  clock.clearTimeout(cancelled);
  clock.setTimeout(() => {
    fired.push(`outer@${clock.now()}`);
    clock.setTimeout(() => fired.push(`inner@${clock.now()}`), 5);
  }, 10);

  await clock.advance(20);
  assert.deepEqual(fired, ["outer@10", "inner@15"]);
  assert.equal(clock.now(), 20);
  assert.equal(clock.pending(), 0);
});
