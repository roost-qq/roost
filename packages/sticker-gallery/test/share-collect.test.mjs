// SPDX-License-Identifier: MPL-2.0
// Task 062: the sticker collector resolves through the shared attachment
// resolver (#58-12) and emits `attachment.resolved` with usage coordinates
// (#57-07). All offline.
import test from "node:test";
import assert from "node:assert/strict";
import { CONTRACTS } from "@roost/sdk";
import { createHarness, makeAttachment, makeMessage, makePng, toDataUrl } from "./helpers.mjs";

const ATTACHMENT_RESOLVED_EVENT = "attachment.resolved";
const FILEREF = `fil_${"a".repeat(32)}`;

function content(bytes) {
  return { status: "ok", kind: "image", mimeType: "image/png", dataUrl: toDataUrl("image/png", bytes), bytes: bytes.byteLength, ref: FILEREF };
}

/** Resolver with the 062 shared capability backed by a counting inner resolve. */
function sharedResolverHarness(harness, options = {}) {
  const state = { sharedCalls: [], innerCalls: [], usageKeys: [] };
  const inner = {
    async resolve(input) {
      state.innerCalls.push(input);
      return options.content ?? content(makePng(100, 100));
    },
  };
  const resolver = {
    resolveShared(input) {
      state.sharedCalls.push(input);
      // In-flight + short-TTL dedup mirroring the qq-media resolver contract.
      if (state.pending !== undefined) return state.pending;
      const key = `${input.platform.length}:${input.platform}:${input.botId.length}:${input.botId}:${input.messageId.length}:${input.messageId}:${input.attachmentIndex}`;
      state.usageKeys.push(key);
      state.pending = inner.resolve(input).finally(() => { state.pending = undefined; });
      return state.pending;
    },
    usageKeyOf(request) {
      return `${request.platform.length}:${request.platform}:${request.botId.length}:${request.botId}:${request.messageId.length}:${request.messageId}:${request.attachmentIndex}`;
    },
  };
  harness.removeResolver?.();
  harness.resolverProvide = harness.ctx.provide(CONTRACTS.attachmentResolve, resolver);
  return { resolver, state };
}

test("collector resolves one attachment through the shared resolver exactly once", async () => {
  const harness = await createHarness({ galleryConfig: { sources: { groups: true } } });
  const { state } = sharedResolverHarness(harness);
  try {
    await harness.emitAndWait(makeMessage());
    assert.equal(state.sharedCalls.length, 1);
    assert.equal(state.innerCalls.length, 1);
    assert.deepEqual(state.sharedCalls[0].attachmentIndex, 0);
    assert.equal((await harness.service.stats()).sessionCollected, 1);
  } finally {
    await harness.cleanup();
  }
});

test("collector emits attachment.resolved with ref coordinates and without URLs", async () => {
  const harness = await createHarness({ galleryConfig: { sources: { groups: true } } });
  const { state } = sharedResolverHarness(harness);
  const events = [];
  const off = harness.ctx.on(ATTACHMENT_RESOLVED_EVENT, (payload) => events.push(payload));
  try {
    await harness.emitAndWait(makeMessage());
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      platform: "local", botId: "local-bot", messageId: "m-1", attachmentIndex: 0,
      ref: FILEREF, kind: "image",
      usage: { refKind: "message", refId: state.usageKeys[0] },
    });
    assert.equal(JSON.stringify(events).includes("example.test"), false);
  } finally {
    off();
    await harness.cleanup();
  }
});

test("collector falls back to plain resolve for resolvers without the shared capability", async () => {
  const harness = await createHarness({ galleryConfig: { sources: { groups: true } } });
  try {
    await harness.emitAndWait(makeMessage());
    assert.equal(harness.resolverState.calls, 1);
    assert.equal((await harness.service.stats()).sessionCollected, 1);
  } finally {
    await harness.cleanup();
  }
});
