// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createScriptedAiChat } from "../src/index.ts";

const req = (text = "hi") => ({ messages: [{ role: "user", content: text }] });

test("scripted AI chat consumes content/finishReason/model in order and records calls with injected now", async () => {
  let tick = 500;
  const ai = createScriptedAiChat(
    [
      { content: "first", finishReason: "length", model: "m-alpha" },
      { content: "second" },
    ],
    { now: () => (tick += 10) },
  );
  const r1 = await ai.chat(req("one"));
  assert.deepEqual(r1, { content: "first", finishReason: "length", model: "m-alpha" });
  const r2 = await ai.chat(req("two"));
  assert.deepEqual(r2, { content: "second", finishReason: "stop" });
  assert.notEqual(r1, r2);
  assert.equal(ai.calls.length, 2);
  assert.equal(ai.calls[0].kind, "chat");
  assert.equal(ai.calls[0].at, 510);
  assert.equal(ai.calls[1].at, 520);
  assert.equal(ai.calls[0].request.messages[0].content, "one");
});

test("scripted AI throws string or Error entries in order and continues with later entries", async () => {
  const customError = new Error("upstream 502");
  customError.name = "ProviderError";
  const ai = createScriptedAiChat([
    { error: "plain failure" },
    { error: customError },
    { content: "after errors" },
  ]);
  await assert.rejects(() => ai.chat(req()), (error) => {
    assert.equal(error.message, "plain failure");
    return true;
  });
  await assert.rejects(() => ai.chat(req()), (error) => {
    assert.equal(error, customError);
    assert.equal(error.name, "ProviderError");
    return true;
  });
  assert.deepEqual(await ai.chat(req()), { content: "after errors", finishReason: "stop" });
});

test("scripted AI chatStream emits streamChunks, single content or chunkSize slices and returns full response", async () => {
  const ai = createScriptedAiChat([
    { streamChunks: ["ab", "cd"], model: "m-stream" },
    { content: "solo" },
    { streamChunks: ["ab", "cd", "ef"], finishReason: "stop", model: "m-chunk" },
    { streamChunks: ["x", "y"], content: "explicit-content" },
  ]);
  const deltas1 = [];
  const s1 = await ai.chatStream(req(), (d) => deltas1.push(d));
  assert.deepEqual(deltas1, ["ab", "cd"]);
  assert.deepEqual(s1, { content: "abcd", finishReason: "stop", model: "m-stream" });

  const deltas2 = [];
  await ai.chatStream(req(), (d) => deltas2.push(d));
  assert.deepEqual(deltas2, ["solo"]);

  const deltas3 = [];
  const s3 = await ai.chatStream(req(), (d) => deltas3.push(d));
  assert.deepEqual(deltas3, ["ab", "cd", "ef"]);
  assert.equal(s3.content, "abcdef");

  const deltas4 = [];
  const s4 = await ai.chatStream(req(), (d) => deltas4.push(d));
  assert.deepEqual(deltas4, ["x", "y"]);
  assert.equal(s4.content, "explicit-content");

  const chatFromChunks = createScriptedAiChat([{ streamChunks: ["p", "q"] }]);
  assert.deepEqual(await chatFromChunks.chat(req()), { content: "pq", finishReason: "stop" });

  const sliced = createScriptedAiChat([{ content: "abcdefgh" }], { chunkSize: 3 });
  const parts = [];
  await sliced.chatStream(req(), (d) => parts.push(d));
  assert.deepEqual(parts, ["abc", "def", "gh"]);
});

test("scripted AI stream error after partial chunks emits deltas then throws; plain error emits none", async () => {
  const ai = createScriptedAiChat([
    { streamChunks: ["part1", "part2"], error: "stream cut mid-way" },
    { error: new Error("immediate") },
  ]);
  const got = [];
  await assert.rejects(() => ai.chatStream(req(), (d) => got.push(d)), /stream cut mid-way/);
  assert.deepEqual(got, ["part1", "part2"]);

  const got2 = [];
  await assert.rejects(() => ai.chatStream(req(), (d) => got2.push(d)), /immediate/);
  assert.deepEqual(got2, []);
});

test("scripted AI default exhaustion throws and exhausted:'empty' returns empty response deterministically", async () => {
  const ai = createScriptedAiChat([{ content: "only" }]);
  await ai.chat(req());
  await assert.rejects(() => ai.chat(req()), /scripted-ai: script exhausted \(1 entries, request #2\)/);
  await assert.rejects(() => ai.chatStream(req(), () => {}), /scripted-ai: script exhausted/);

  const empty = createScriptedAiChat([], { exhausted: "empty" });
  assert.deepEqual(await empty.chat(req()), { content: "", finishReason: "stop" });
  const deltas = [];
  assert.deepEqual(await empty.chatStream(req(), (d) => deltas.push(d)), { content: "", finishReason: "stop" });
  assert.deepEqual(deltas, []);

  const singleObj = createScriptedAiChat({ content: "single" });
  assert.equal((await singleObj.chat(req())).content, "single");

  const shared = createScriptedAiChat([{ content: "c1" }, { content: "c2" }]);
  const streamText = [];
  await shared.chatStream(req(), (d) => streamText.push(d));
  assert.equal((await shared.chat(req())).content, "c2");
  assert.deepEqual(streamText, ["c1"]);
  assert.deepEqual(shared.calls.map((c) => c.kind), ["chatStream", "chat"]);
});

test("scripted AI rejects malformed scripts and invalid options at creation time", () => {
  const badScripts = [
    null,
    undefined,
    [null],
    [42],
    [new Date()],
    [{ content: 123 }],
    [{ error: 123 }],
    [{ finishReason: 1 }],
    [{ model: false }],
    [{ streamChunks: ["ok", 1] }],
    [{ unknown: "field" }],
  ];
  for (const script of badScripts) {
    assert.throws(() => createScriptedAiChat(script), /scripted-ai:/, String(script));
  }
  const sparse = [undefined];
  assert.throws(() => createScriptedAiChat(sparse), /must be a plain object/);
  assert.throws(() => createScriptedAiChat([], { exhausted: "repeat" }), /exhausted must be "throw" or "empty"/);
  assert.throws(() => createScriptedAiChat([], { chunkSize: 0 }), /chunkSize must be a positive integer/);
  assert.throws(() => createScriptedAiChat([], { chunkSize: 1.5 }), /chunkSize must be a positive integer/);
  assert.throws(() => createScriptedAiChat([], { now: "not-fn" }), /now must be a function/);
});

test("scripted AI script and streamChunks inputs are copied so later caller mutation has no effect", async () => {
  const script = [{ content: "original", streamChunks: ["o"] }];
  const ai = createScriptedAiChat(script);
  script.push({ content: "injected" });
  script[0].content = "mutated";
  script[0].streamChunks.push("mutated-chunk");
  assert.equal((await ai.chat(req())).content, "original");
  await assert.rejects(() => ai.chat(req()), /exhausted/);

  const single = { content: "fresh-original", streamChunks: ["a"] };
  const ai2 = createScriptedAiChat(single);
  single.content = "mutated-again";
  assert.equal((await ai2.chat(req())).content, "fresh-original");
});

test("scripted AI honors AbortSignal before calls, between stream chunks and rejects non-function onDelta", async () => {
  const preAi = createScriptedAiChat([{ content: "never" }]);
  const preAbort = new AbortController();
  preAbort.abort("stop-now");
  await assert.rejects(() => preAi.chat({ ...req(), signal: preAbort.signal }), (error) => {
    assert.equal(error.name, "AbortError");
    assert.equal(error.message, "stop-now");
    return true;
  });
  assert.equal(preAi.calls.length, 0);

  const ai = createScriptedAiChat([{ streamChunks: ["a", "b", "c"] }]);
  const mid = new AbortController();
  const seen = [];
  await assert.rejects(
    () =>
      ai.chatStream({ ...req(), signal: mid.signal }, (d) => {
        seen.push(d);
        mid.abort();
      }),
    (error) => {
      assert.equal(error.name, "AbortError");
      return true;
    },
  );
  assert.deepEqual(seen, ["a"]);
  await assert.rejects(() => ai.chatStream(req(), null), /onDelta must be a function/);
});
