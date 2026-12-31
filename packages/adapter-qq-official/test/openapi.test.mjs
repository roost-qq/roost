// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { QQOpenApi } from "../src/index.ts";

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
    return handler(url, init);
  };
  return { calls, fetchImpl };
}

test("openapi adds QQBot authorization and sends group/private messages", async () => {
  const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ id: "msg-1" }));
  const api = new QQOpenApi({ token: async () => "tok-abc", fetchImpl });
  const payload = { content: "hello", msg_type: 0 };
  const groupReceipt = await api.sendGroupMessage("GROUP_OPENID", payload);
  const privateReceipt = await api.sendPrivateMessage("USER_OPENID", payload);
  assert.deepEqual(groupReceipt, { id: "msg-1" });
  assert.deepEqual(privateReceipt, { id: "msg-1" });
  assert.equal(calls[0].url, "https://api.sgroup.qq.com/v2/groups/GROUP_OPENID/messages");
  assert.equal(calls[1].url, "https://api.sgroup.qq.com/v2/users/USER_OPENID/messages");
  for (const call of calls) {
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.headers.Authorization, "QQBot tok-abc");
    assert.equal(call.init.headers["Content-Type"], "application/json");
    assert.deepEqual(call.body, payload);
  }
});

test("openapi supports a custom baseUrl and sync token provider", async () => {
  const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ id: "x" }));
  const api = new QQOpenApi({ token: () => "sync-token", baseUrl: "https://example.test/api/", fetchImpl });
  await api.sendPrivateMessage("U1", { content: "hi", msg_type: 0 });
  assert.equal(calls[0].url, "https://example.test/api/v2/users/U1/messages");
  assert.equal(calls[0].init.headers.Authorization, "QQBot sync-token");
});

test("openapi getGatewayUrl returns the url field", async () => {
  const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ url: "wss://gateway.example/ws" }));
  const api = new QQOpenApi({ token: () => "t", fetchImpl });
  const url = await api.getGatewayUrl();
  assert.equal(url, "wss://gateway.example/ws");
  assert.equal(calls[0].url, "https://api.sgroup.qq.com/gateway");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].body, undefined);
});

test("openapi throws on non-2xx responses with status and summary", async () => {
  const fetchImpl = async () => jsonResponse({ code: 11244, message: "invalid request" }, 400);
  const api = new QQOpenApi({ token: () => "t", fetchImpl });
  await assert.rejects(
    () => api.sendGroupMessage("G1", { content: "x", msg_type: 0 }),
    (error) => {
      assert.match(error.message, /HTTP 400/);
      assert.match(error.message, /invalid request/);
      return true;
    },
  );
});

test("openapi treats 204 responses as an empty object", async () => {
  const api = new QQOpenApi({
    token: () => "t",
    fetchImpl: async () => new Response(null, { status: 204 }),
  });
  const result = await api.request("DELETE", "/v2/example");
  assert.deepEqual(result, {});
});

test("openapi forwards msg_seq in group payloads", async () => {
  const { calls, fetchImpl } = recordingFetch(() => jsonResponse({ id: "msg-seq" }));
  const api = new QQOpenApi({ token: () => "t", fetchImpl });
  await api.sendGroupMessage("G1", { content: "hello", msg_type: 0, msg_id: "in-1", msg_seq: 2 });
  assert.deepEqual(calls[0].body, { content: "hello", msg_type: 0, msg_id: "in-1", msg_seq: 2 });
});

test("openapi error summaries truncate on Unicode boundaries without lone surrogates", async () => {
  const longBody = `bad ${"😀".repeat(200)} tail`;
  const fetchImpl = async () => new Response(longBody, { status: 400 });
  const api = new QQOpenApi({ token: () => "t", fetchImpl });
  await assert.rejects(
    () => api.sendGroupMessage("G1", { content: "x", msg_type: 0 }),
    (error) => {
      assert.match(error.message, /HTTP 400/);
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(error.message), false);
      assert.equal(error.message.includes("tail"), false);
      return true;
    },
  );
  const loneFetch = async () => new Response("boom \uD800 body", { status: 500 });
  const loneApi = new QQOpenApi({ token: () => "t", fetchImpl: loneFetch });
  await assert.rejects(
    () => loneApi.sendGroupMessage("G1", { content: "x", msg_type: 0 }),
    (error) => {
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(error.message), false);
      assert.ok(error.message.includes("\uFFFD"));
      return true;
    },
  );
});
