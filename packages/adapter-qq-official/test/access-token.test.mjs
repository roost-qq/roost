// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { AccessTokenProvider } from "../dist/index.js";

const APP_ID = "100000001";
const SECRET = "test-client-secret-value";
const ENDPOINT = "https://bots.qq.com/app/getAppAccessToken";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : undefined });
    return handler(url, init, calls.length);
  };
  return { calls, fetchImpl };
}

test("access token posts appId and clientSecret to the default endpoint", async () => {
  const { calls, fetchImpl } = recordingFetch(() =>
    jsonResponse({ access_token: "tok-1", expires_in: 7200 }),
  );
  const provider = new AccessTokenProvider({ appId: APP_ID, clientSecret: SECRET, fetchImpl });
  const token = await provider.get();
  assert.equal(token, "tok-1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ENDPOINT);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(calls[0].body, { appId: APP_ID, clientSecret: SECRET });
});

test("access token is cached until it is about to expire", async () => {
  let now = 1_000;
  const { calls, fetchImpl } = recordingFetch((_url, _init, n) =>
    jsonResponse({ access_token: `tok-${n}`, expires_in: 120 }),
  );
  const provider = new AccessTokenProvider({
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl,
    now: () => now,
  });
  assert.equal(await provider.get(), "tok-1");
  now += 59_999;
  assert.equal(await provider.get(), "tok-1");
  assert.equal(calls.length, 1);
  now += 1;
  assert.equal(await provider.get(), "tok-2");
  assert.equal(calls.length, 2);
});

test("concurrent get calls share a single token request", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let requestCount = 0;
  const fetchImpl = async () => {
    requestCount += 1;
    await gate;
    return jsonResponse({ access_token: "shared-token", expires_in: 7200 });
  };
  const provider = new AccessTokenProvider({ appId: APP_ID, clientSecret: SECRET, fetchImpl });
  const first = provider.get();
  const second = provider.get();
  release();
  const tokens = await Promise.all([first, second]);
  assert.deepEqual(tokens, ["shared-token", "shared-token"]);
  assert.equal(requestCount, 1);
});

test("access token failures are readable and never leak clientSecret", async () => {
  const failing = recordingFetch(() =>
    jsonResponse({ code: 1000, message: `bad app ${SECRET}` }, 401),
  );
  const provider = new AccessTokenProvider({
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl: failing.fetchImpl,
  });
  await assert.rejects(
    () => provider.get(),
    (error) => {
      assert.match(error.message, /HTTP 401/);
      assert.equal(error.message.includes(SECRET), false);
      return true;
    },
  );

  const network = new AccessTokenProvider({
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl: async () => {
      throw new Error(`network down for ${SECRET}`);
    },
  });
  await assert.rejects(
    () => network.get(),
    (error) => {
      assert.match(error.message, /request failed/);
      assert.equal(error.message.includes(SECRET), false);
      return true;
    },
  );
});

test("access token rejects non-JSON responses", async () => {
  const provider = new AccessTokenProvider({
    appId: APP_ID,
    clientSecret: SECRET,
    fetchImpl: async () => new Response("not json", { status: 200 }),
  });
  await assert.rejects(() => provider.get(), /not JSON/);
});
