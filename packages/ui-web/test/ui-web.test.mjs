// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSandboxSession, UiWebError } from "../src/index.ts";
import { assertJsonMediaType } from "../src/server.ts";
import { startTestServer } from "./helpers.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const assetsDir = join(here, "..", "assets");

const SECRET_PROBES = ["sandbox-local-fake-key", "real-secret-key", "Bearer "];

async function withServer(options, fn) {
  const session = await createSandboxSession({ script: (request) => `reply:${request.lastUserText}` });
  const logs = [];
  const server = await startTestServer({
    runtime: session.runtime,
    port: 0,
    assetsDir,
    logger: (line) => { logs.push(line); },
    ...options,
  });
  try {
    return await fn({ server, session, logs });
  } finally {
    await server.close();
    await session.dispose();
  }
}

function assertNoSecrets(text) {
  for (const probe of SECRET_PROBES) {
    assert.ok(!text.includes(probe), `surface must not contain ${probe}`);
  }
}

async function getJson(url, init) {
  const response = await fetch(url, init);
  const body = await response.text();
  return { status: response.status, headers: response.headers, body, json: body.length > 0 ? JSON.parse(body) : null };
}

test("GET /api/v1/status returns redacted runtime summary", async () => {
  await withServer({}, async ({ server }) => {
    const { status, json } = await getJson(`${server.url}/api/v1/status`);
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.state, "ready");
    assert.equal(json.model, "sandbox-fake-model");
    assert.equal(Array.isArray(json.fibers), true);
    assert.equal(Array.isArray(json.modules), true);
    assertNoSecrets(JSON.stringify(json));
    assert.equal(json.apiKey, undefined);
    assert.equal(json.baseUrl, undefined);
  });
});

test("GET /api/v1/ui/registry exposes versioned uiApi entries", async () => {
  await withServer({}, async ({ server }) => {
    const { status, json } = await getJson(`${server.url}/api/v1/ui/registry`);
    assert.equal(status, 200);
    assert.equal(json.uiApi, 1);
    assert.equal(json.entries[0].id, "ui-web");
    assert.equal(json.entries[0].kind, "ui");
  });
});

test("POST chat/messages requires JSON content type (415) and rejects malformed bodies (400)", async () => {
  await withServer({}, async ({ server }) => {
    const wrongType = await fetch(`${server.url}/api/v1/chat/messages`, { method: "POST", body: "text=hi" });
    assert.equal(wrongType.status, 415);
    const wrongPayload = await wrongType.json();
    assert.equal(wrongPayload.error.code, "ROOST-E-WEB-004");

    const malformed = await getJson(`${server.url}/api/v1/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(malformed.status, 400);
    assert.equal(malformed.json.error.code, "ROOST-E-WEB-003");
  });
});

test("POST chat/messages rejects oversized (413), non-object, unknown, role, blank, overlong and control-char payloads", async () => {
  await withServer({}, async ({ server }) => {
    const post = (body) => getJson(`${server.url}/api/v1/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    const oversized = await post(JSON.stringify({ text: "a".repeat(70_000) }));
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.error.code, "ROOST-E-WEB-005");

    const nonObject = await post("[1,2]");
    assert.equal(nonObject.status, 400);

    const unknownField = await post(JSON.stringify({ text: "hi", extra: 1 }));
    assert.equal(unknownField.status, 400);
    assert.match(unknownField.json.error.message, /unknown request field/);

    const roleField = await post(JSON.stringify({ text: "hi", role: "owner" }));
    assert.equal(roleField.status, 400);
    assert.match(roleField.json.error.message, /role/);

    const blank = await post(JSON.stringify({ text: "   " }));
    assert.equal(blank.status, 400);

    const overlong = await post(JSON.stringify({ text: "x".repeat(4001) }));
    assert.equal(overlong.status, 400);

    const control = await post(JSON.stringify({ text: "a\u0007b" }));
    assert.equal(control.status, 400);

    const badSender = await post(JSON.stringify({ text: "hi", senderId: "local:" }));
    assert.equal(badSender.status, 400);
  });
});

test("POST chat/messages delivers through the runtime and replies over SSE", async () => {
  await withServer({}, async ({ server }) => {
    const events = [];
    const response = await fetch(`${server.url}/api/v1/events`);
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const reader = response.body.getReader();
    let buffer = "";
    const readUntil = async (needle) => {
      for (;;) {
        if (buffer.includes(needle)) return buffer;
        const chunk = await reader.read();
        buffer += new TextDecoder().decode(chunk.value);
        events.push(buffer);
      }
    };
    await readUntil("event: ready");
    await readUntil("event: status");
    const posted = await getJson(`${server.url}/api/v1/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({ text: "hello web" }),
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.ok, true);
    assert.equal(posted.json.channelId, "local");
    const stream = await readUntil("reply:hello web");
    assert.match(stream, /event: message/);
    assert.match(stream, /"direction":"out"/);
    await reader.cancel();
  });
});

test("POST chat/reset resets the session; default sender is not owner so /status is denied", async () => {
  await withServer({ mode: "sandbox" }, async ({ server }) => {
    const reset = await getJson(`${server.url}/api/v1/chat/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.ok, true);

    const denied = await getJson(`${server.url}/api/v1/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "/status" }),
    });
    assert.equal(denied.status, 200);
    const session = await fetch(`${server.url}/api/v1/sandbox/events`).then((r) => r.json());
    const outbound = session.events.filter((event) => event.kind === "outbound").map((event) => event.text).join("\n");
    assert.match(outbound, /无权限/);
  });
});

test("sandbox endpoints are 404 in web mode and served in sandbox mode", async () => {
  await withServer({ mode: "web" }, async ({ server }) => {
    const events = await getJson(`${server.url}/api/v1/sandbox/events`);
    assert.equal(events.status, 404);
    const scenarios = await getJson(`${server.url}/api/v1/sandbox/scenarios`);
    assert.equal(scenarios.status, 404);
  });
  await withServer({ mode: "sandbox" }, async ({ server }) => {
    const events = await getJson(`${server.url}/api/v1/sandbox/events`);
    assert.equal(events.status, 200);
    assert.equal(events.json.ok, true);
    const scenarios = await getJson(`${server.url}/api/v1/sandbox/scenarios`);
    assert.equal(scenarios.status, 200);
    assert.deepEqual(scenarios.json.scenarios, []);
  });
});

test("cross-origin Origin is rejected with 403; same-origin passes", async () => {
  await withServer({}, async ({ server }) => {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) };
    const evil = await fetch(`${server.url}/api/v1/chat/messages`, { ...init, headers: { ...init.headers, origin: "http://evil.example:8080" } });
    assert.equal(evil.status, 403);
    assert.equal((await evil.json()).error.code, "ROOST-E-WEB-006");
    const ok = await fetch(`${server.url}/api/v1/chat/messages`, { ...init, headers: { ...init.headers, origin: server.url } });
    assert.equal(ok.status, 200);
  });
});

test("unknown API routes are 404, wrong methods are 405, both structured", async () => {
  await withServer({}, async ({ server }) => {
    const missing = await getJson(`${server.url}/api/v1/nope`);
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, "ROOST-E-WEB-001");
    const wrongMethod = await fetch(`${server.url}/api/v1/status`, { method: "POST" });
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).error.code, "ROOST-E-WEB-002");
  });
});

test("static assets are served with security headers and CSP default-src 'self'", async () => {
  await withServer({}, async ({ server }) => {
    const page = await fetch(`${server.url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.equal(page.headers.get("content-security-policy"), "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    const pageBody = await page.text();
    assert.match(pageBody, /<script src="\/assets\/app.js" type="module"/);

    const script = await fetch(`${server.url}/assets/app.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /text\/javascript/);

    const head = await fetch(`${server.url}/assets/styles.css`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    const sandboxPage = await fetch(`${server.url}/sandbox`);
    assert.equal(sandboxPage.status, 200);
    assert.match(await sandboxPage.text(), /sandbox\.js/);
  });
});

test("path traversal, encoded dots, backslash, NUL and unknown assets are rejected (404)", async () => {
  await withServer({}, async ({ server }) => {
    const cases = [
      "/assets/../package.json",
      "/assets/%2e%2e/package.json",
      "/assets/..%2fpackage.json",
      "/assets/%5c..%5cpackage.json",
      "/assets/app.js%00.html",
      "/assets/missing.js",
      "/assets/app.txt",
      "//etc/passwd",
    ];
    for (const path of cases) {
      const response = await fetch(`${server.url}${path}`);
      assert.equal(response.status, 404, `${path} must be 404`);
      const payload = await response.json();
      assert.equal(payload.ok, false);
      assert.equal(payload.error.code, "ROOST-E-WEB-007");
    }
  });
});

test("SSE clients are independent and cleaned up on disconnect; heartbeat is bounded", async () => {
  await withServer({ heartbeatMs: 30 }, async ({ server }) => {
    const controller = new AbortController();
    const first = await fetch(`${server.url}/api/v1/events`, { signal: controller.signal });
    const firstReader = first.body.getReader();
    await firstReader.read();
    const second = await fetch(`${server.url}/api/v1/events`);
    const secondReader = second.body.getReader();
    await secondReader.read();
    assert.equal(second.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(server.clientCount, 2);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(server.clientCount, 1, "disconnected client must be removed from the hub");
    const stillAlive = await fetch(`${server.url}/api/v1/status`);
    assert.equal(stillAlive.status, 200);
    await secondReader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(server.clientCount, 0, "cancelled client must be removed from the hub");
  });
});

test("server.close() is idempotent, destroys connections and stops serving", async () => {
  const session = await createSandboxSession({});
  const server = await startTestServer({ runtime: session.runtime, port: 0, assetsDir });
  const url = server.url;
  await server.close();
  await server.close();
  await assert.rejects(fetch(`${url}/api/v1/status`), Error);
  await session.dispose();
});

test("concurrent requests are all answered correctly", async () => {
  await withServer({}, async ({ server }) => {
    const requests = Array.from({ length: 12 }, () => getJson(`${server.url}/api/v1/status`));
    const results = await Promise.all(requests);
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.equal(result.json.ok, true);
    }
  });
});

test("server logs never contain message bodies or secrets", async () => {
  await withServer({}, async ({ server, logs }) => {
    await getJson(`${server.url}/api/v1/chat/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "TOP-SECRET-BODY" }),
    });
    const joined = logs.join("\n");
    assert.ok(!joined.includes("TOP-SECRET-BODY"), "logs must not contain message bodies");
    assertNoSecrets(joined);
    assert.match(joined, /\[ui-web\] POST \/api\/v1\/chat\/messages 200 \d+ms/);
  });
});

test("sandbox scenario run endpoint forwards to injected tools", async () => {
  await withServer({
    mode: "sandbox",
    sandbox: {
      listScenarios: () => [{ id: "SC-X", path: "scenarios/x.yaml" }],
      runScenario: async (ref) => ({ id: ref.id ?? ref.path ?? "", ok: true, diff: [] }),
    },
  }, async ({ server }) => {
    const listed = await getJson(`${server.url}/api/v1/sandbox/scenarios`);
    assert.equal(listed.json.scenarios.length, 1);
    const run = await getJson(`${server.url}/api/v1/sandbox/scenarios/run`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({ id: "SC-X" }),
    });
    assert.equal(run.status, 200);
    assert.equal(run.json.result.ok, true);
    const missingRef = await getJson(`${server.url}/api/v1/sandbox/scenarios/run`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.url },
      body: JSON.stringify({}),
    });
    assert.equal(missingRef.status, 400);
  });
});

test("static frontend assets contain no external URLs, no innerHTML sinks and carry license headers", async () => {
  const files = ["index.html", "sandbox.html", "app.js", "sandbox.js", "styles.css"];
  for (const name of files) {
    const text = await readFile(join(assetsDir, name), "utf8");
    assert.ok(!/https?:\/\//.test(text), `${name} must not reference external URLs`);
    assert.ok(!text.includes("innerHTML"), `${name} must not use innerHTML`);
    assert.ok(!text.includes("document.write"), `${name} must not use document.write`);
    assert.ok(/SPDX-License-Identifier: MPL-2.0/.test(text), `${name} must carry the SPDX header`);
  }
  const page = await readFile(join(assetsDir, "index.html"), "utf8");
  assert.ok(!page.includes("<script>"), "no inline scripts (CSP)");
});

test("UiWebError carries HTTP status mapping", () => {
  assert.equal(new UiWebError("ROOST-E-WEB-005", "too large").statusCode, 413);
  assert.equal(new UiWebError("ROOST-E-WEB-006", "origin").statusCode, 403);
  assert.equal(new UiWebError("ROOST-E-WEB-009", "internal").statusCode, 500);
});

/** Raw-socket request helper: full control over Host and header order. */
function rawRequest(port, requestLine, headers) {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`${requestLine}\r\n${headers.join("\r\n")}\r\nConnection: close\r\n\r\n`);
    });
    let raw = "";
    sock.on("data", (chunk) => { raw += chunk.toString(); });
    sock.on("close", () => resolve(raw));
    sock.on("error", reject);
  });
}

/**
 * Request that resolves with the status line only, then destroys the socket:
 * used for SSE (the stream never ends by design).
 */
function rawRequestStatus(port, requestLine, headers) {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write(`${requestLine}\r\n${headers.join("\r\n")}\r\nConnection: close\r\n\r\n`);
    });
    let raw = "";
    sock.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.includes("\r\n\r\n") || raw.includes("\n\n")) {
        sock.destroy();
        resolve(raw.split("\r\n")[0]);
      }
    });
    sock.on("error", () => resolve(raw.split("\r\n")[0]));
    setTimeout(() => { sock.destroy(); resolve(raw.split("\r\n")[0]); }, 2000).unref();
  });
}

test("Host allow-list rejects external, missing, wrong-port, userinfo and malformed Hosts (403)", async () => {
  await withServer({}, async ({ server }) => {
    const cases = [
      ["external host", ["Host: example.invalid"], "403"],
      ["no host header (HTTP/1.0)", ["X-Ignored: 1"], "403", "GET /api/v1/status HTTP/1.0"],
      ["wrong port", [`Host: 127.0.0.1:${server.port + 1}`], "403"],
      ["port 0 style", ["Host: 127.0.0.1:"], "403"],
      ["no port", ["Host: 127.0.0.1"], "403"],
      ["userinfo", [`Host: user@127.0.0.1:${server.port}`], "403"],
      ["bare ipv6", [`Host: ::1:${server.port}`], "403"],
      ["ipv6 unclosed", [`Host: [::1:${server.port}`], "403"],
      ["lookalike loopback", [`Host: 127.0.0.1.evil.test:${server.port}`], "403"],
      ["trailing dot", [`Host: localhost.:${server.port}`], "403"],
      ["uppercase mismatch name", [`Host: EVIL.test:${server.port}`], "403"],
      ["oversized host", [`Host: ${"a".repeat(300)}:${server.port}`], "403"],
    ];
    for (const [label, headers, expected, requestLine = "GET /api/v1/status HTTP/1.1"] of cases) {
      const raw = await rawRequest(server.port, requestLine, headers);
      assert.match(raw, new RegExp(`^HTTP/1.1 ${expected}`), `${label} must be ${expected}`);
      assert.match(raw, /ROOST-E-WEB-010/, `${label} must carry a structured error`);
    }
  });
});

test("Host allow-list accepts loopback Hosts on the listening port; proxy headers are ignored", async () => {
  await withServer({}, async ({ server }) => {
    const request = (headers, requestLine = "GET /api/v1/status HTTP/1.1") => rawRequest(server.port, requestLine, headers);
    for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `[::1]:${server.port}`, `LOCALHOST:${server.port}`]) {
      const raw = await request([`Host: ${host}`]);
      assert.match(raw, /^HTTP\/1\.1 200/, `Host ${host} must be accepted`);
    }
    const withProxy = await request([`Host: 127.0.0.1:${server.port}`, `X-Forwarded-Host: evil.test:${server.port}`, `X-Forwarded-For: 1.2.3.4`]);
    assert.match(withProxy, /^HTTP\/1\.1 200/, "proxy headers must never override the Host check");

    const proxyOnly = await rawRequestStatus(server.port, "GET /api/v1/status HTTP/1.0", ["X-Forwarded-Host: 127.0.0.1"]);
    assert.match(proxyOnly, /^HTTP\/1\.1 403/, "X-Forwarded-Host must not substitute a missing Host");

    // Node's parser keeps only the first Host header; the smuggled second
    // header must never be able to override it (fail-closed on the first).
    const evilFirst = await request(["Host: example.invalid", `Host: 127.0.0.1:${server.port}`]);
    assert.match(evilFirst, /^HTTP\/1\.1 403/, "a smuggled second Host must not override the first");
    const joinedRaw = await rawRequest(server.port, "GET /api/v1/status HTTP/1.1", [`Host: 127.0.0.1:${server.port}, example.invalid:${server.port}`]);
    assert.match(joinedRaw, /^HTTP\/1\.1 403/, "a comma-joined multi-Host value must be rejected");
  });
});

test("Host check covers static assets and SSE, not only the API", async () => {
  await withServer({}, async ({ server }) => {
    const staticCase = await rawRequest(server.port, "GET / HTTP/1.1", ["Host: example.invalid"]);
    assert.match(staticCase, /^HTTP\/1\.1 403/);
    const sseCase = await rawRequestStatus(server.port, "GET /api/v1/events HTTP/1.1", ["Host: example.invalid"]);
    assert.match(sseCase, /^HTTP\/1\.1 403/);
    const assetOk = await rawRequest(server.port, "GET / HTTP/1.1", [`Host: 127.0.0.1:${server.port}`]);
    assert.match(assetOk, /^HTTP\/1\.1 200/);
    const sseOk = await rawRequestStatus(server.port, "GET /api/v1/events HTTP/1.1", [`Host: 127.0.0.1:${server.port}`]);
    assert.match(sseOk, /^HTTP\/1\.1 200/);
  });
});

test("JSON media type matching is exact: +json subtypes and malformed parameters are 415", async () => {
  assert.throws(() => assertJsonMediaType("application/json-patch+json"), /application\/json/);
  assert.throws(() => assertJsonMediaType("application/merge-patch+json"), /application\/json/);
  assert.throws(() => assertJsonMediaType("text/json"), /application\/json/);
  assert.throws(() => assertJsonMediaType("application/json;"), /malformed parameter/);
  assert.throws(() => assertJsonMediaType("application/json;;"), /malformed parameter/);
  assert.throws(() => assertJsonMediaType("application/json;charset"), /malformed parameter/);
  assert.throws(() => assertJsonMediaType('application/json;cha"rset=utf-8'), /malformed parameter/);
  assert.throws(() => assertJsonMediaType('application/json;charset="utf-8'), /malformed parameter/);
  assert.doesNotThrow(() => assertJsonMediaType("application/json"));
  assert.doesNotThrow(() => assertJsonMediaType("Application/JSON"));
  assert.doesNotThrow(() => assertJsonMediaType("  application/json  "));
  assert.doesNotThrow(() => assertJsonMediaType("application/json;charset=utf-8"));
  assert.doesNotThrow(() => assertJsonMediaType("application/json; charset=UTF-8"));
  assert.doesNotThrow(() => assertJsonMediaType('application/json; charset="utf-8"'));

  await withServer({}, async ({ server }) => {
    const post = (contentType) => getJson(`${server.url}/api/v1/chat/messages`, {
      method: "POST",
      headers: contentType === undefined ? {} : { "content-type": contentType },
      body: JSON.stringify({ text: "hi" }),
    });
    const patch = await post("application/json-patch+json");
    assert.equal(patch.status, 415);
    assert.equal(patch.json.error.code, "ROOST-E-WEB-004");
    const missing = await post(undefined);
    assert.equal(missing.status, 415);
    const charset = await post("application/json; charset=utf-8");
    assert.equal(charset.status, 200);
    const uppercase = await post("APPLICATION/JSON");
    assert.equal(uppercase.status, 200);
    const malformed = await post("application/json;charset");
    assert.equal(malformed.status, 415);
  });
});

test("sandbox run endpoint applies the same JSON media type rules", async () => {
  await withServer({ mode: "sandbox" }, async ({ server }) => {
    const res = await getJson(`${server.url}/api/v1/sandbox/scenarios/run`, {
      method: "POST",
      headers: { "content-type": "application/json-patch+json", origin: server.url },
      body: JSON.stringify({ id: "SC-X" }),
    });
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, "ROOST-E-WEB-004");
  });
});
