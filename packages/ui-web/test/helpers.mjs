// SPDX-License-Identifier: MPL-2.0
/** Test-only server helpers for @roost/ui-web (no product code changes). */
import { createUiWebServer } from "../src/index.ts";

/**
 * Ports rejected by WHATWG fetch / undici (`TypeError: fetch failed`, cause
 * `bad port`). Hosts whose dynamic port range covers these values (for example
 * Windows default ranges configured to start at 1024) can hand one out as an
 * ephemeral `port: 0` server port, so tests must never `fetch` such a URL.
 */
export const FORBIDDEN_FETCH_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const MAX_SAFE_PORT_ATTEMPTS = 8;

export function isForbiddenFetchPort(port) {
  return FORBIDDEN_FETCH_PORTS.has(port);
}

/** Creates servers until one binds a port that `fetch` accepts; forbidden attempts are closed. */
export async function openSafePortServer(create, attempts = MAX_SAFE_PORT_ATTEMPTS) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const server = await create();
    if (!isForbiddenFetchPort(server.port)) return server;
    await server.close();
  }
  throw new Error(`ui-web test helper: no fetch-safe port after ${attempts} attempts`);
}

export function startTestServer(options) {
  return openSafePortServer(() => createUiWebServer({ port: 0, ...options }));
}
