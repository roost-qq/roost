// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createTestHost, createVirtualClock, makeMessage } from "../dist/index.js";

test("createTestHost loads modules, records events and disposes cleanly", async () => {
  const clock = createVirtualClock(50);
  const seen = [];
  const fake = {
    name: "fake",
    apply(ctx) {
      ctx.provide("fake.service@1", { ok: true });
      ctx.on("message.received", (message) => seen.push(message.id));
    },
  };
  const host = createTestHost({ clock, modules: [{ module: fake }] });
  assert.equal(host.ctx.has("fake.service@1"), true);
  assert.equal(host.ctx.fibers.length, 1);

  let lateLoaded = false;
  host.load({
    name: "late",
    apply() {
      lateLoaded = true;
    },
  });
  assert.equal(lateLoaded, true);
  assert.equal(host.ctx.fibers.length, 2);

  const message = makeMessage({ id: "m1" });
  host.emitMessage(message);
  assert.deepEqual(seen, ["m1"]);
  assert.equal(host.events.length, 1);
  assert.equal(host.events[0].type, "message.received");
  assert.equal(host.events[0].at, 50);
  assert.equal(host.events[0].message.id, "m1");

  await host.advance(5);
  assert.equal(host.clock.now(), 55);

  await host.dispose();
  assert.equal(host.ctx.fibers.length, 0);
  assert.equal(host.ctx.has("fake.service@1"), false);
  host.emitMessage(makeMessage({ id: "m2" }));
  assert.equal(host.events.length, 1);
});
