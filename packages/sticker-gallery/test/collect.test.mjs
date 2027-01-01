// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  createHarness,
  deferred,
  derivedScopeId,
  derivedSenderId,
  imageContent,
  makeAttachment,
  makeGif,
  makeJpeg,
  makeMessage,
  makePng,
  makeWebp,
} from "./helpers.mjs";

function imageByFilename(map) {
  const mimeFor = (name) => {
    if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
    if (name.endsWith(".gif")) return "image/gif";
    if (name.endsWith(".webp")) return "image/webp";
    return "image/png";
  };
  return (input) => {
    const bytes = map[input.attachment.filename] ?? makePng(100, 100);
    return imageContent({ bytes, mime: mimeFor(input.attachment.filename) });
  };
}

test("collects a valid inbound sticker into files.store kind sticker with retain usage and index metadata", async () => {
  const h = await createHarness({ resolver: () => imageContent({ bytes: makePng(100, 100) }) });
  try {
    const message = makeMessage({
      id: "m-collect-1",
      channel: { id: "group-1", type: "group" },
      sender: { id: "raw-user-1" },
      attachments: [makeAttachment({ filename: "../../etc/passwd/sticker.png" })],
    });
    await h.emitAndWait(message);
    const list = await h.service.list();
    assert.equal(list.total, 1);
    assert.equal(list.entries.length, 1);
    const entry = list.entries[0];
    const bytes = makePng(100, 100);
    assert.match(entry.id, /^stg_[0-9a-f]{32}$/);
    assert.match(entry.ref, /^fil_[0-9a-f]{32}$/);
    assert.equal(entry.sha256, h.host.sha256(bytes));
    assert.equal(entry.contentType, "image/png");
    assert.equal(entry.filename, "sticker.png");
    assert.equal(entry.size, bytes.byteLength);
    assert.equal(entry.width, 100);
    assert.equal(entry.height, 100);
    assert.equal(entry.source.platform, "local");
    assert.equal(entry.source.botId, "local-bot");
    assert.equal(entry.source.scopeId, derivedScopeId(h.host, "group-1"));
    assert.equal(entry.source.messageId, "m-collect-1");
    assert.equal(entry.source.senderId, derivedSenderId(h.host, "local", "local-bot", "raw-user-1"));
    assert.match(entry.source.senderId, /^h_[0-9a-f]{16}$/);
    assert.notEqual(entry.source.senderId, "raw-user-1");
    assert.equal(entry.collectedAt, h.clock.now);

    const stat = await h.store.stat(entry.ref);
    assert.equal(stat.kind, "sticker");
    assert.equal(stat.usageCount, 1);
    assert.equal(stat.sha256, entry.sha256);
    assert.equal(stat.size, bytes.byteLength);
    assert.equal(stat.meta.source, "sticker-gallery");
    assert.equal(stat.meta.entryId, entry.id);
    assert.equal(stat.meta.width, 100);
    assert.equal(stat.meta.height, 100);
    const storeStats = await h.store.stats();
    assert.equal(storeStats.perKind.sticker.count, 1);
    assert.equal(storeStats.perKind.sticker.bytes, bytes.byteLength);
    assert.equal(storeStats.usages, 1);

    const stats = await h.service.stats();
    assert.equal(stats.entries, 1);
    assert.equal(stats.bytes, bytes.byteLength);
    assert.equal(stats.sessionCollected, 1);
    assert.equal(stats.sessionSkipped, 0);
    assert.equal(stats.hourlyCount, 1);
    assert.equal(stats.maxEntries, 500);
    assert.equal(stats.maxTotalBytes, 50 * 1024 * 1024);
    assert.equal(stats.maxPerHour, 30);
  } finally {
    await h.cleanup();
  }
});

test("accepts threshold boundary values for size, longest edge and aspect ratio across all four formats", async () => {
  const bytesByFile = {
    "min.png": makePng(100, 100, 5120),
    "max.png": makePng(200, 200, 1024 * 1024),
    "edge.png": makePng(1024, 1024, 5120),
    "tall.png": makePng(300, 400, 5120),
    "wide.png": makePng(900, 500, 5120),
    "a.jpg": makeJpeg(400, 400, 5120),
    "b.gif": makeGif(400, 400, 5120),
    "c.webp": makeWebp(400, 400, 5120),
  };
  const h = await createHarness({ resolver: imageByFilename(bytesByFile) });
  try {
    let index = 0;
    for (const filename of Object.keys(bytesByFile)) {
      index += 1;
      const mime = filename.endsWith(".png") ? "image/png"
        : filename.endsWith(".jpg") ? "image/jpeg"
          : filename.endsWith(".gif") ? "image/gif" : "image/webp";
      await h.emitAndWait(makeMessage({
        id: `m-boundary-${index}`,
        attachments: [makeAttachment({ filename, contentType: mime })],
      }));
    }
    const list = await h.service.list({ limit: 200 });
    assert.equal(list.total, 8);
    const byName = new Map(list.entries.map((entry) => [entry.filename, entry]));
    assert.equal(byName.get("min.png").size, 5120);
    assert.equal(byName.get("max.png").size, 1024 * 1024);
    assert.equal(byName.get("edge.png").width, 1024);
    assert.equal(byName.get("tall.png").width / byName.get("tall.png").height, 0.75);
    assert.equal(byName.get("wide.png").width / byName.get("wide.png").height, 1.8);
    assert.equal(byName.get("a.jpg").contentType, "image/jpeg");
    assert.equal(byName.get("b.gif").contentType, "image/gif");
    assert.equal(byName.get("c.webp").contentType, "image/webp");
    const stats = await h.service.stats();
    assert.equal(stats.sessionCollected, 8);
    assert.equal(stats.sessionSkipped, 0);
  } finally {
    await h.cleanup();
  }
});

test("rejects out-of-range size, edge, ratio, unsupported magic and MIME mismatches with fixed reason codes", async () => {
  const logs = [];
  const bytesByFile = {
    "small.png": makePng(100, 100, 5119),
    "large.png": makePng(100, 100, 1024 * 1024 + 1),
    "edge.png": makePng(1025, 1025, 5120),
    "tall.png": makePng(296, 400, 5120),
    "wide.png": makePng(905, 500, 5120),
    "fake.png": makePng(100, 100, 5120),
  };
  const fakeBytes = Uint8Array.from(makePng(100, 100, 5120));
  fakeBytes.set([0x42, 0x4d], 0);
  const h = await createHarness({
    logger: (line) => logs.push(line),
    resolver: (input) => {
      const name = input.attachment.filename;
      if (name === "fake.png") return imageContent({ bytes: fakeBytes, mime: "image/png" });
      if (name === "mismatch.png") return imageContent({ bytes: makePng(100, 100), mime: "image/gif", declaredMime: "image/png" });
      if (name === "sniff.png") return imageContent({ bytes: makePng(100, 100), mime: "image/gif", declaredMime: "image/gif" });
      return imageContent({ bytes: bytesByFile[name] ?? makePng(100, 100) });
    },
  });
  try {
    let index = 0;
    for (const filename of [...Object.keys(bytesByFile), "mismatch.png", "sniff.png"]) {
      index += 1;
      await h.emitAndWait(makeMessage({
        id: `m-reject-${index}`,
        attachments: [makeAttachment({ filename })],
      }));
    }
    const list = await h.service.list();
    assert.equal(list.total, 0);
    const stats = await h.service.stats();
    assert.equal(stats.entries, 0);
    assert.equal(stats.sessionCollected, 0);
    assert.equal(stats.sessionSkipped, 8);
    const joined = logs.join("\n");
    for (const reason of ["too_small", "too_large", "edge_too_large", "ratio_out_of_range", "format_unsupported", "mime_mismatch"]) {
      assert.ok(joined.includes(`skipped (${reason})`), `missing reason ${reason}`);
    }
  } finally {
    await h.cleanup();
  }
});

test("honors the configured format allowlist and excludes BMP from the 044/046 chain", async () => {
  const h = await createHarness({
    galleryConfig: { thresholds: { allowedFormats: ["png"] } },
    resolver: (input) => {
      if (input.attachment.filename === "g.gif") return imageContent({ bytes: makeGif(100, 100), mime: "image/gif" });
      if (input.attachment.filename === "b.bmp") return imageContent({ bytes: Uint8Array.from([0x42, 0x4d, ...new Array(5120).fill(0)]), mime: "image/bmp" });
      return imageContent({ bytes: makePng(100, 100) });
    },
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-fmt-1", attachments: [makeAttachment({ filename: "g.gif", contentType: "image/gif" })] }));
    await h.emitAndWait(makeMessage({ id: "m-fmt-2", attachments: [makeAttachment({ filename: "b.bmp", contentType: "image/bmp" })] }));
    await h.emitAndWait(makeMessage({ id: "m-fmt-3", attachments: [makeAttachment({ filename: "ok.png" })] }));
    const list = await h.service.list();
    assert.equal(list.total, 1);
    assert.equal(list.entries[0].filename, "ok.png");
    assert.equal((await h.service.stats()).sessionSkipped, 2);
  } finally {
    await h.cleanup();
  }
});

test("dedupes identical content by sha256 and resolves concurrent duplicate messages only once", async () => {
  const bytes = makePng(120, 120);
  const gate = deferred();
  const h = await createHarness({
    resolver: (_input, calls) => (calls === 1 ? gate.promise : imageContent({ bytes })),
  });
  try {
    const message = makeMessage({ id: "m-dedupe-1" });
    h.emit(message);
    h.emit(message);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.resolverState.calls, 1, "concurrent duplicate message must not resolve twice");
    gate.resolve(imageContent({ bytes }));
    await h.service.whenIdle();
    assert.equal((await h.service.list()).total, 1);

    h.emit(message);
    await h.service.whenIdle();
    assert.equal(h.resolverState.calls, 1, "already seen message is not processed again");

    await h.emitAndWait(makeMessage({ id: "m-dedupe-2" }));
    assert.equal(h.resolverState.calls, 2);
    const list = await h.service.list();
    assert.equal(list.total, 1, "same content under a new message must be deduped by sha256");
    const storeStats = await h.store.stats();
    assert.equal(storeStats.perKind.sticker.count, 1, "no second files.store asset is created for duplicate content");
    const stats = await h.service.stats();
    assert.equal(stats.sessionCollected, 1);
    assert.equal(stats.sessionSkipped, 1);
  } finally {
    await h.cleanup();
  }
});

test("enforces the hourly collection cap and resets after the sliding window", async () => {
  let counter = 0;
  const logs = [];
  const h = await createHarness({
    logger: (line) => logs.push(line),
    galleryConfig: { limits: { maxPerHour: 2 } },
    resolver: () => {
      counter += 1;
      return imageContent({ bytes: makePng(60 + counter, 60 + counter) });
    },
  });
  try {
    await h.emitAndWait(makeMessage({ id: "m-rate-1" }));
    await h.emitAndWait(makeMessage({ id: "m-rate-2" }));
    await h.emitAndWait(makeMessage({ id: "m-rate-3" }));
    assert.equal(h.resolverState.calls, 2, "rate-limited candidate must be skipped before resolving");
    assert.equal((await h.service.list()).total, 2);
    assert.equal((await h.service.stats()).hourlyCount, 2);
    assert.ok(logs.join("\n").includes("skipped (rate_limited)"));

    h.clock.now += 3_600_001;
    await h.emitAndWait(makeMessage({ id: "m-rate-4" }));
    assert.equal(h.resolverState.calls, 3);
    const stats = await h.service.stats();
    assert.equal(stats.entries, 3);
    assert.equal(stats.hourlyCount, 1);
  } finally {
    await h.cleanup();
  }
});

test("enforces maxEntries and maxTotalBytes quotas without writing index entries", async () => {
  let counter = 0;
  const makeDistinct = () => {
    counter += 1;
    return imageContent({ bytes: makePng(70 + counter, 70 + counter, 5120) });
  };
  const entryLimited = await createHarness({
    galleryConfig: { limits: { maxEntries: 2 } },
    resolver: makeDistinct,
  });
  try {
    await entryLimited.emitAndWait(makeMessage({ id: "m-entry-1" }));
    await entryLimited.emitAndWait(makeMessage({ id: "m-entry-2" }));
    await entryLimited.emitAndWait(makeMessage({ id: "m-entry-3" }));
    assert.equal(entryLimited.resolverState.calls, 2);
    assert.equal((await entryLimited.service.list()).total, 2);
    assert.equal((await entryLimited.service.stats()).sessionSkipped, 1);
  } finally {
    await entryLimited.cleanup();
  }

  const byteLimited = await createHarness({
    galleryConfig: { limits: { maxEntries: 10, maxTotalBytes: 10240 } },
    resolver: makeDistinct,
  });
  try {
    await byteLimited.emitAndWait(makeMessage({ id: "m-byte-1" }));
    await byteLimited.emitAndWait(makeMessage({ id: "m-byte-2" }));
    await byteLimited.emitAndWait(makeMessage({ id: "m-byte-3" }));
    assert.equal(byteLimited.resolverState.calls, 3);
    const list = await byteLimited.service.list();
    assert.equal(list.total, 2);
    const stats = await byteLimited.service.stats();
    assert.equal(stats.bytes, 10240);
    assert.equal(stats.sessionSkipped, 1);
    assert.equal(stats.sessionCollected, 2);
  } finally {
    await byteLimited.cleanup();
  }
});

test("source policy switches groups/private/channel and owner-only contributors", async () => {
  let counter = 0;
  const resolver = () => {
    counter += 1;
    return imageContent({ bytes: makePng(80 + counter, 80 + counter) });
  };
  const noGroups = await createHarness({ galleryConfig: { sources: { groups: false, private: true } }, resolver });
  try {
    await noGroups.emitAndWait(makeMessage({ id: "m-src-g1", channel: { id: "g1", type: "group" } }));
    assert.equal(noGroups.resolverState.calls, 0);
    await noGroups.emitAndWait(makeMessage({ id: "m-src-p1", channel: { id: "p1", type: "private" } }));
    assert.equal(noGroups.resolverState.calls, 1);
    assert.equal((await noGroups.service.list()).total, 1);
  } finally {
    await noGroups.cleanup();
  }

  const noPrivate = await createHarness({ galleryConfig: { sources: { groups: true, private: false } }, resolver });
  try {
    await noPrivate.emitAndWait(makeMessage({ id: "m-src-p2", channel: { id: "p2", type: "private" } }));
    assert.equal(noPrivate.resolverState.calls, 0);
    await noPrivate.emitAndWait(makeMessage({ id: "m-src-c2", channel: { id: "c2", type: "channel" } }));
    assert.equal(noPrivate.resolverState.calls, 0);
    await noPrivate.emitAndWait(makeMessage({ id: "m-src-g2", channel: { id: "g2", type: "group" } }));
    assert.equal(noPrivate.resolverState.calls, 1);
  } finally {
    await noPrivate.cleanup();
  }

  const ownersOnly = await createHarness({
    galleryConfig: { sources: { collectWho: "owner", owners: ["local:user-1", "user-2", "qq:user-3"] } },
    resolver,
  });
  try {
    await ownersOnly.emitAndWait(makeMessage({ id: "m-own-1", sender: { id: "user-3" } }));
    assert.equal(ownersOnly.resolverState.calls, 0, "qualified owner on another platform must not match");
    await ownersOnly.emitAndWait(makeMessage({ id: "m-own-2", sender: { id: "user-1" } }));
    await ownersOnly.emitAndWait(makeMessage({ id: "m-own-3", sender: { id: "user-2" } }));
    assert.equal(ownersOnly.resolverState.calls, 2);
    assert.equal((await ownersOnly.service.list()).total, 2);
  } finally {
    await ownersOnly.cleanup();
  }
});

test("resolve failures, unsupported results, non-image content and timeouts are skipped without breaking the pipeline", async () => {
  const logs = [];
  const h = await createHarness({
    logger: (line) => logs.push(line),
    galleryConfig: { resolveTimeoutMs: 25 },
    resolver: (input) => {
      const name = input.attachment.filename;
      if (name === "throw.png") throw new Error("boom https://secret.example.test/x?token=abc");
      if (name === "undef.png") return undefined;
      if (name === "unsupported.png") return { status: "unsupported", kind: "image", reason: "content too large" };
      if (name === "text.png") return { status: "ok", kind: "file-text", text: "secret file text", truncated: false, mimeType: "text/plain" };
      if (name === "hang.png") return new Promise(() => {});
      return imageContent({ bytes: makePng(90, 90) });
    },
  });
  try {
    for (const name of ["throw.png", "undef.png", "unsupported.png", "text.png", "hang.png"]) {
      await h.emitAndWait(makeMessage({ id: `m-fail-${name}`, attachments: [makeAttachment({ filename: name })] }));
    }
    const statsAfterFailures = await h.service.stats();
    assert.equal(statsAfterFailures.entries, 0);
    assert.equal(statsAfterFailures.sessionCollected, 0);
    assert.ok(statsAfterFailures.sessionSkipped >= 5);

    await h.emitAndWait(makeMessage({ id: "m-fail-good", attachments: [makeAttachment({ filename: "good.png" })] }));
    assert.equal((await h.service.list()).total, 1);
    const joined = logs.join("\n");
    assert.ok(joined.includes("skipped (resolve_failed)"), "resolve failures must be classified as resolve_failed");
    assert.ok(!joined.includes("skipped (internal_error)"), "resolver errors must not surface as internal errors");
    for (const forbidden of ["boom", "secret.example.test", "token=abc", "secret file text", "content too large"]) {
      assert.ok(!joined.includes(forbidden), `log leaked ${forbidden}`);
    }
  } finally {
    await h.cleanup();
  }
});

test("missing resolver/files.store and files.store put/retain failures skip cleanly without dirty index", async () => {
  const noStore = await createHarness({ withStore: false });
  try {
    await noStore.emitAndWait(makeMessage({ id: "m-nostore-1" }));
    assert.equal(noStore.resolverState.calls, 0, "missing files.store is detected before resolving");
    assert.equal((await noStore.service.list()).total, 0);
    assert.equal((await noStore.service.stats()).sessionSkipped, 1);
  } finally {
    await noStore.cleanup();
  }

  const noResolver = await createHarness({ withResolver: false });
  try {
    await noResolver.emitAndWait(makeMessage({ id: "m-noresolver-1" }));
    assert.equal((await noResolver.service.list()).total, 0);
    assert.equal((await noResolver.service.stats()).sessionSkipped, 1);
  } finally {
    await noResolver.cleanup();
  }

  const releases = [];
  const putFailStore = {
    async put() { throw new Error("quota exceeded"); },
    async retain() {},
    async release(options) { releases.push(options); },
  };
  const putFail = await createHarness({ storeService: putFailStore });
  try {
    await putFail.emitAndWait(makeMessage({ id: "m-putfail-1" }));
    assert.equal((await putFail.service.list()).total, 0);
    assert.equal((await putFail.service.stats()).sessionSkipped, 1);
    assert.equal(releases.length, 0);
  } finally {
    await putFail.cleanup();
  }

  const retainReleases = [];
  const ref = `fil_${"a".repeat(32)}`;
  const retainFailStore = {
    async put() { return { ref, deduped: false }; },
    async retain() { throw new Error("retain failed"); },
    async release(options) { retainReleases.push(options); },
  };
  const retainFail = await createHarness({ storeService: retainFailStore });
  try {
    await retainFail.emitAndWait(makeMessage({ id: "m-retainfail-1" }));
    assert.equal((await retainFail.service.list()).total, 0);
    assert.equal((await retainFail.service.stats()).sessionSkipped, 1);
    assert.equal(retainReleases.length, 1);
    assert.equal(retainReleases[0].ref, ref);
    assert.equal(retainReleases[0].refKind, "sticker-gallery");
    assert.match(retainReleases[0].refId, /^stg_[0-9a-f]{32}$/);
  } finally {
    await retainFail.cleanup();
  }
});

test("privacy minimisation hashes senderId, sanitizes filenames and keeps logs/meta free of sensitive data", async () => {
  const logs = [];
  const bytes = makePng(100, 100);
  const h = await createHarness({
    logger: (line) => logs.push(line),
    resolver: () => imageContent({ bytes }),
  });
  try {
    const message = makeMessage({
      id: "msg-secret-456",
      sender: { id: "raw-sender-secret-123" },
      attachments: [makeAttachment({
        filename: "../../secret/dir/photo.png",
        url: "https://secret.example.test/path?token=tok123",
      })],
    });
    await h.emitAndWait(message);
    const list = await h.service.list();
    assert.equal(list.total, 1);
    const entry = list.entries[0];
    assert.equal(entry.filename, "photo.png");
    assert.match(entry.source.senderId, /^h_[0-9a-f]{16}$/);
    const entryJson = JSON.stringify(entry);
    const stat = await h.store.stat(entry.ref);
    const metaJson = JSON.stringify(stat.meta);
    const joinedLogs = logs.join("\n");
    const base64 = Buffer.from(bytes).toString("base64");
    for (const forbidden of ["raw-sender-secret-123", "scope-1", "secret.example.test", "tok123", "data:image", base64.slice(0, 32), "../.."]) {
      assert.ok(!entryJson.includes(forbidden), `entry leaked ${forbidden}`);
      assert.ok(!metaJson.includes(forbidden), `meta leaked ${forbidden}`);
      assert.ok(!joinedLogs.includes(forbidden), `log leaked ${forbidden}`);
    }
    assert.ok(joinedLogs.includes("[sticker-gallery] collected stg_"));
  } finally {
    await h.cleanup();
  }

  const raw = await createHarness({
    galleryConfig: { privacy: { hashSenderId: false, includeMessageId: false, includeFilename: false } },
    resolver: () => imageContent({ bytes }),
  });
  try {
    await raw.emitAndWait(makeMessage({
      id: "msg-raw-1",
      sender: { id: "raw-user-9" },
      attachments: [makeAttachment({ filename: "hidden.png" })],
    }));
    const entry = (await raw.service.list()).entries[0];
    assert.equal(entry.source.senderId, "raw-user-9");
    assert.equal("messageId" in entry.source, false);
    assert.equal(entry.filename, "sticker.png");
  } finally {
    await raw.cleanup();
  }
});
