// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createSandboxSession } from "../src/index.ts";
import { FORBIDDEN_FETCH_PORTS, isForbiddenFetchPort, openSafePortServer, startTestServer } from "./helpers.mjs";

test("isForbiddenFetchPort flags undici blocked ports and allows ephemeral-safe ports", () => {
  for (const port of [0, 5060, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]) {
    assert.equal(isForbiddenFetchPort(port), true, `port ${port} must be rejected by fetch`);
  }
  for (const port of [1024, 8787, 12345, 49152, 65535]) {
    assert.equal(isForbiddenFetchPort(port), false, `port ${port} must be allowed`);
  }
  assert.equal(FORBIDDEN_FETCH_PORTS.size > 80, true);
});

test("openSafePortServer closes forbidden-port attempts and returns the first safe server", async () => {
  const closed = [];
  const fake = (port) => ({ port, close: async () => { closed.push(port); } });
  const ports = [6000, 6665, 49152];
  const server = await openSafePortServer(async () => fake(ports.shift()));
  assert.equal(server.port, 49152);
  assert.deepEqual(closed, [6000, 6665]);
  await assert.rejects(() => openSafePortServer(async () => fake(10080), 2), /fetch-safe port/);
  assert.equal(closed.filter((port) => port === 10080).length, 2);
});

test("startTestServer yields a port that fetch can reach", async () => {
  const session = await createSandboxSession({});
  try {
    for (let round = 0; round < 3; round += 1) {
      const server = await startTestServer({ runtime: session.runtime, port: 0 });
      try {
        assert.equal(isForbiddenFetchPort(server.port), false);
        const response = await fetch(`${server.url}/api/v1/status`);
        assert.equal(response.status, 200);
        await response.body?.cancel();
      } finally {
        await server.close();
      }
    }
  } finally {
    await session.dispose();
  }
});
