// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createFileStore } from "@roost/filestore";
import {
  C, FIX, collectStream, expectCode, expectSyncCode, exportText, parseNdjson, sha256Hex, withHarness, withRawDb,
} from "./helpers.mjs";

test("root handle defaults owner to runtime and exposes full operations", async () => {
  await withHarness({}, async ({ store }) => {
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    await store.retain({ ref, refKind: "message", refId: "m1" });
    await store.release({ ref, refKind: "message", refId: "m1" });
    assert.equal((await store.sweep()).removedFiles, 0);
    assert.equal((await store.stats()).assets, 1);
  });
});

test("forScope validates owner and allowed keys; defaults quarantine and sweep to denied (007)", async () => {
  await withHarness({}, async ({ store }) => {
    expectSyncCode({ run: () => store.forScope({}), code: C.INVALID_INPUT });
    expectSyncCode({ run: () => store.forScope({ owner: "bad owner" }), code: C.INVALID_INPUT });
    expectSyncCode({ run: () => store.forScope({ owner: "alice", extra: 1 }), code: C.INVALID_INPUT });
    expectSyncCode({ run: () => store.forScope(null), code: C.INVALID_INPUT });
    const scoped = store.forScope({ owner: "alice" });
    const { ref } = await scoped.put({ kind: "temp", bytes: FIX.text });
    await expectCode({ promise: scoped.quarantine({ ref, reason: "x" }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: scoped.sweep(), code: C.PERMISSION_DENIED });
  });
});

test("put allowedKinds restriction and scopeId anti-forgery on scoped handles", async () => {
  await withHarness({}, async ({ dir, store }) => {
    const scoped = store.forScope({ owner: "alice", scopeId: "scope-S1", allowedKinds: ["image"] });
    await expectCode({ promise: scoped.put({ kind: "audio", bytes: FIX.mp3Id3 }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: scoped.put({ kind: "image", bytes: FIX.png, scopeId: "scope-S2" }), code: C.PERMISSION_DENIED });
    const a = await scoped.put({ kind: "image", bytes: FIX.png });
    const b = await scoped.put({ kind: "image", bytes: FIX.png, scopeId: "scope-S1" });
    const rows = withRawDb({ dir }, (db) => db.all("SELECT scope_id AS s, owner AS o FROM filestore_asset WHERE id IN (?, ?) ORDER BY id", [a.ref, b.ref]));
    assert.ok(rows.every((r) => r.s === "scope-S1" && r.o === "alice"));
    expectSyncCode({ run: () => scoped.forScope({ owner: "alice", scopeId: "scope-S2" }), code: C.PERMISSION_DENIED });
    const child = scoped.forScope({ owner: "alice", scopeId: "scope-S1" });
    assert.equal((await child.getBytes(a.ref)).size, FIX.png.byteLength);
    await expectCode({ promise: child.put({ kind: "audio", bytes: FIX.mp3Id3 }), code: C.PERMISSION_DENIED });
  });
});

test("derived scope lists intersect with parent and can only narrow rights (never widen)", async () => {
  await withHarness({}, async ({ store }) => {
    const parent = store.forScope({ owner: "alice", allowedKinds: ["image", "audio"], allowQuarantine: false, allowSweep: false });
    expectSyncCode({ run: () => parent.forScope({ owner: "alice", allowedKinds: ["image", "document"] }), code: C.PERMISSION_DENIED });
    expectSyncCode({ run: () => parent.forScope({ owner: "alice", allowQuarantine: true }), code: C.PERMISSION_DENIED });
    expectSyncCode({ run: () => parent.forScope({ owner: "alice", allowSweep: true }), code: C.PERMISSION_DENIED });
    const child = parent.forScope({ owner: "alice", allowedKinds: ["image"] });
    await expectCode({ promise: child.put({ kind: "audio", bytes: FIX.mp3Id3 }), code: C.PERMISSION_DENIED });
    const img = await child.put({ kind: "image", bytes: FIX.png });
    await expectCode({ promise: child.quarantine({ ref: img.ref, reason: "x" }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: child.sweep(), code: C.PERMISSION_DENIED });
  });
});

test("get/getBytes/stat/verify visibility is allowedKinds OR own owner; existing forbidden is 007 and missing is 003", async () => {
  await withHarness({}, async ({ store }) => {
    const aliceOpen = store.forScope({ owner: "alice" });
    const ownDoc = await aliceOpen.put({ kind: "document", bytes: FIX.pdf });
    const bobImg = (await store.forScope({ owner: "bob" }).put({ kind: "image", bytes: FIX.png })).ref;
    const bobAudio = (await store.forScope({ owner: "bob" }).put({ kind: "audio", bytes: FIX.mp3Id3 })).ref;
    const alice = store.forScope({ owner: "alice", allowedKinds: ["image"] });
    assert.equal((await alice.get(ownDoc.ref)).size, FIX.pdf.byteLength, "own-owner asset visible outside allowedKinds");
    assert.equal((await alice.get(bobImg)).size, FIX.png.byteLength, "allowedKinds asset visible for other owner");
    assert.equal((await alice.getBytes(bobImg)).size, FIX.png.byteLength);
    assert.equal((await alice.stat(bobImg)).kind, "image");
    assert.equal((await alice.verify({ ref: bobImg })).ok, true);
    await expectCode({ promise: alice.get(bobAudio), code: C.PERMISSION_DENIED });
    await expectCode({ promise: alice.getBytes(bobAudio), code: C.PERMISSION_DENIED });
    await expectCode({ promise: alice.stat(bobAudio), code: C.PERMISSION_DENIED });
    await expectCode({ promise: alice.verify({ ref: bobAudio }), code: C.PERMISSION_DENIED });
    const missing = `fil_${"b".repeat(32)}`;
    await expectCode({ promise: alice.get(missing), code: C.NOT_FOUND });
    await expectCode({ promise: alice.stat(missing), code: C.NOT_FOUND });
  });
});

test("list visibility for scoped handles matches canSee including unrestricted kinds and narrowed empty allowedKinds", async () => {
  await withHarness({}, async ({ store }) => {
    const alice = store.forScope({ owner: "alice" });
    const ownDoc = await alice.put({ kind: "document", bytes: FIX.pdf });
    const bobImg = (await store.forScope({ owner: "bob" }).put({ kind: "image", bytes: FIX.png })).ref;
    const bobAudio = (await store.forScope({ owner: "bob" }).put({ kind: "audio", bytes: FIX.mp3Id3 })).ref;
    assert.deepEqual(new Set(await alice.list()), new Set([ownDoc.ref, bobImg, bobAudio]));
    const restricted = store.forScope({ owner: "alice", allowedKinds: ["image"] });
    assert.deepEqual(new Set(await restricted.list()), new Set([ownDoc.ref, bobImg]));
    const narrowedEmpty = restricted.forScope({ owner: "alice", allowedKinds: [] });
    assert.deepEqual(await narrowedEmpty.list(), [ownDoc.ref], "empty allowedKinds subset still shows own-owner assets");
    await expectCode({ promise: narrowedEmpty.get(bobImg), code: C.PERMISSION_DENIED });
  });
});

test("retain enforces allowedRefKinds and visibility; release only touches own owner rows (composite owner key)", async () => {
  await withHarness({}, async ({ store }) => {
    const shared = (await store.forScope({ owner: "bob" }).put({ kind: "image", bytes: FIX.png })).ref;
    const alice = store.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    await expectCode({ promise: alice.retain({ ref: shared, refKind: "session", refId: "s1" }), code: C.PERMISSION_DENIED });
    await alice.retain({ ref: shared, refKind: "message", refId: "shared-msg-id" });
    await store.retain({ ref: shared, refKind: "message", refId: "shared-msg-id" });
    assert.equal((await store.stat(shared)).usageCount, 2, "same refKind/refId under different owners creates two usage rows");
    await expectCode({ promise: alice.release({ ref: shared, refKind: "session", refId: "shared-msg-id" }), code: C.PERMISSION_DENIED });
    await alice.release({ ref: shared, refKind: "message", refId: "shared-msg-id" });
    assert.equal((await store.stat(shared)).usageCount, 1, "alice release removed only alice owner row, root/runtime pin remains");
    await alice.release({ ref: shared, refKind: "message", refId: "shared-msg-id" });
    assert.equal((await store.stat(shared)).usageCount, 1, "idempotent cross-owner-safe release");
    await store.forScope({ owner: "alice" }).release({ ref: `fil_${"c".repeat(32)}`, refKind: "message", refId: "x" });
  });
});

test("root release uses handle.owner (default runtime) and cannot delete other owners usage rows", async () => {
  await withHarness({}, async ({ store, dir }) => {
    const { ref } = await store.forScope({ owner: "bob" }).put({ kind: "image", bytes: FIX.png });
    await store.forScope({ owner: "bob" }).retain({ ref, refKind: "message", refId: "m-bob" });
    await store.release({ ref, refKind: "message", refId: "m-bob" });
    const owners = withRawDb({ dir }, (db) => db.all("SELECT owner FROM filestore_usage").map((r) => r.owner));
    assert.deepEqual(owners, ["bob"], "root handle release only deletes rows with owner === runtime");
  });
});

test("quarantine scoped default 007, explicit allowQuarantine with visibility check, parent cannot be overridden", async () => {
  await withHarness({}, async ({ store }) => {
    const bobAsset = (await store.forScope({ owner: "bob" }).put({ kind: "audio", bytes: FIX.mp3Id3 })).ref;
    const quarantinePermitted = store.forScope({ owner: "alice", allowedKinds: ["image"], allowQuarantine: true });
    await expectCode({ promise: quarantinePermitted.quarantine({ ref: bobAsset, reason: "invisible?" }), code: C.PERMISSION_DENIED });
    assert.equal((await store.stat(bobAsset)).quarantined, false);
    const aliceOwn = await store.forScope({ owner: "alice" }).put({ kind: "temp", bytes: FIX.text });
    await quarantinePermitted.quarantine({ ref: aliceOwn.ref, reason: "own content abuse" });
    assert.equal((await store.stat(aliceOwn.ref)).quarantined, true);
  });
});

test("root handle with allowQuarantine:false / allowSweep:false also denied 007 (fail-closed config)", async () => {
  await withHarness({ storeOptions: { allowQuarantine: false, allowSweep: false } }, async ({ store }) => {
    const { ref } = await store.put({ kind: "temp", bytes: FIX.text });
    await expectCode({ promise: store.quarantine({ ref, reason: "x" }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: store.sweep(), code: C.PERMISSION_DENIED });
    expectSyncCode({ run: () => store.forScope({ owner: "alice", allowQuarantine: true }), code: C.PERMISSION_DENIED });
    expectSyncCode({ run: () => store.forScope({ owner: "alice", allowSweep: true }), code: C.PERMISSION_DENIED });
    const child = store.forScope({ owner: "alice" });
    await expectCode({ promise: child.quarantine({ ref, reason: "x" }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: child.sweep(), code: C.PERMISSION_DENIED });
  });
});

test("scoped sweep only removes owner-owned unreferenced candidates and allowedKinds-bound kind filter", async () => {
  await withHarness({ startNow: 1000, storeOptions: { kinds: { temp: { ttlMs: 100, maxBytes: 0, maxEntries: 0 } } } }, async ({ store, clock }) => {
    const alice = store.forScope({ owner: "alice", allowSweep: true, allowedKinds: ["temp"] });
    const bob = store.forScope({ owner: "bob" });
    const a1 = await alice.put({ kind: "temp", bytes: FIX.text });
    const b1 = await bob.put({ kind: "temp", bytes: FIX.mp3Id3 });
    clock.advance(500);
    await expectCode({ promise: alice.sweep({ kind: "image" }), code: C.PERMISSION_DENIED });
    const sw = await alice.sweep({ kind: "temp" });
    assert.equal(sw.removedAssets, 1);
    await expectCode({ promise: store.stat(a1.ref), code: C.NOT_FOUND });
    assert.equal((await store.stat(b1.ref)).size, FIX.mp3Id3.byteLength);
  });
});

test("scoped sweep quota uses owner-scoped totals rather than other owners bytes", async () => {
  await withHarness({ storeOptions: { kinds: { image: { ttlMs: 0, maxBytes: 200, maxEntries: 0 } } } }, async ({ store, host }) => {
    await store.forScope({ owner: "bob" }).put({ kind: "image", bytes: new Uint8Array(50).fill(1) });
    await store.forScope({ owner: "alice" }).put({ kind: "image", bytes: new Uint8Array(40).fill(2) });
    await store.dispose();
    const reopened = createFileStore({ host, kinds: { image: { ttlMs: 0, maxBytes: 80, maxEntries: 0 } }, orphanMinAgeMs: 0 });
    try {
      const aliceSweep = reopened.forScope({ owner: "alice", allowSweep: true });
      assert.deepEqual(await aliceSweep.sweep(), { removedFiles: 0, removedAssets: 0, freedBytes: 0 }, "alice own 40 bytes <= maxBytes 80");
      const rootSw = await reopened.sweep();
      assert.equal(rootSw.removedAssets, 1, "global 90 > 80 evicts one oldest unreferenced asset");
      assert.equal((await reopened.stats()).assets, 1);
    } finally {
      await reopened.dispose();
    }
  });
});

test("scoped export contains only visible non-quarantined assets and import binds owner to importer", async () => {
  await withHarness({}, async ({ store, dir }) => {
    const bob = store.forScope({ owner: "bob" });
    const bobDoc = await bob.put({ kind: "document", bytes: FIX.pdf });
    await bob.retain({ ref: bobDoc.ref, refKind: "message", refId: "bob-msg" });
    const bobAudio = await bob.put({ kind: "audio", bytes: FIX.mp3Id3 });
    await bob.retain({ ref: bobAudio.ref, refKind: "message", refId: "bob-audio-marker" });
    const bobHidden = await bob.put({ kind: "temp", bytes: FIX.text });
    await store.quarantine({ ref: bobHidden.ref, reason: "hidden" });

    const aliceExp = store.forScope({ owner: "alice", allowedKinds: ["document"] });
    const expStream = await aliceExp.export();
    const archiveText = new TextDecoder().decode(await collectStream(expStream));
    assert.equal(archiveText.includes("bob-audio-marker"), false);
    assert.equal(archiveText.includes("audio"), false, "kind audio outside allowedKinds excluded from scoped export");
    assert.equal(archiveText.includes("bob-msg"), false, "scoped export never leaks another owner's usage refKind/refId");
    const entries = archiveText.trimEnd().split("\n").map((l) => JSON.parse(l)).filter((r) => r.type === "entry");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, "document", "doc kind allowed in export even when owned by bob");
    assert.deepEqual(entries[0].usages, [], "bob-owned usage filtered out of alice scoped export");

    const aliceImp = store.forScope({ owner: "alice" });
    const res = await aliceImp.import(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(archiveText)); c.close(); } }));
    assert.equal(res.importedAssets, 1);
    assert.equal(res.importedUsages, 0);
    const usageOwners = withRawDb({ dir }, (db) => db.all("SELECT DISTINCT owner AS o FROM filestore_usage WHERE ref_id = 'bob-msg'").map((r) => r.o));
    assert.deepEqual(usageOwners, ["bob"], "original bob usage untouched and no forged alice usage copied from filtered export");
    const rootArchive = await exportText(store);
    assert.equal(rootArchive.includes("bob-msg"), true, "root export remains unfiltered and still carries bob usage");
  });
});

test("import rejects archive entry containing forged owner key with 002", async () => {
  await withHarness({}, async ({ store }) => {
    const lines = [
      { type: "header", format: "roost.filestore-export", version: 1, createdAt: 1 },
      { type: "entry", kind: "image", contentType: "image/png", sha256: "a".repeat(64), size: 0, usages: [], owner: "evil" },
      { type: "end" },
    ];
    const text = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
    await assert.rejects(store.import(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } })), (e) => {
      assert.equal(e.code, C.INVALID_INPUT);
      assert.equal(e.message.includes("evil"), false);
      return true;
    });
    assert.equal((await store.stats()).assets, 0);
  });
});

test("onFileEvent scoped subscriber receives only visible asset events and aggregate swept events, isolated from throwing handlers", async () => {
  await withHarness({}, async ({ store }) => {
    const aliceEvents = [];
    const rootEvents = [];
    let throwerCalled = 0;
    const alice = store.forScope({ owner: "alice", allowedKinds: ["image"] });
    await store.onFileEvent((e) => { rootEvents.push(e.type); });
    await store.onFileEvent(() => { throwerCalled += 1; throw new Error("subscriber crash must be isolated"); });
    await alice.onFileEvent((e) => { aliceEvents.push(e); });

    const bobAudio = (await store.forScope({ owner: "bob" }).put({ kind: "audio", bytes: FIX.mp3Id3 })).ref;
    const aliceImg = (await alice.put({ kind: "image", bytes: FIX.png })).ref;
    const bobImgVisible = (await store.forScope({ owner: "bob" }).put({ kind: "image", bytes: FIX.jpeg })).ref;
    await store.forScope({ owner: "bob" }).put({ kind: "audio", bytes: FIX.ogg });
    const createdRefs = aliceEvents.filter((e) => e.type === "created").map((e) => e.ref);
    assert.deepEqual(createdRefs, [aliceImg, bobImgVisible]);

    await store.quarantine({ ref: aliceImg, reason: "bad" });
    assert.ok(aliceEvents.some((e) => e.type === "quarantined" && e.ref === aliceImg));
    assert.equal(aliceEvents.some((e) => e.type === "quarantined" && e.ref === bobAudio), false);

    await store.sweep();
    const sweptForAlice = aliceEvents.filter((e) => e.type === "swept");
    assert.equal(sweptForAlice.length >= 1, true);
    assert.equal("ref" in sweptForAlice[0], false);
    assert.ok(throwerCalled >= 4);
    assert.ok(rootEvents.length > aliceEvents.length);
  });
});

test("view dispose closes only that view and unsubscribes it; root dispose closes shared core and all views", async () => {
  await withHarness({}, async ({ store }) => {
    const view1 = store.forScope({ owner: "v1" });
    const view2 = store.forScope({ owner: "v2" });
    let count1 = 0;
    await view1.onFileEvent(() => { count1 += 1; });
    const { ref } = await store.put({ kind: "image", bytes: FIX.png });
    assert.equal(count1, 1);
    await view1.dispose();
    await view1.dispose();
    await expectCode({ promise: view1.get(ref), code: C.STORE_CLOSED });
    await expectCode({ promise: view1.put({ kind: "image", bytes: FIX.png }), code: C.STORE_CLOSED });
    await expectCode({ promise: view1.list(), code: C.STORE_CLOSED });
    await expectCode({ promise: view1.stats(), code: C.STORE_CLOSED });
    await expectCode({ promise: view1.sweep(), code: C.STORE_CLOSED });
    await expectCode({ promise: view1.release({ ref, refKind: "message", refId: "x" }), code: C.STORE_CLOSED });
    await expectCode({ promise: view1.export(), code: C.STORE_CLOSED });
    expectSyncCode({ run: () => view1.forScope({ owner: "v1b" }), code: C.STORE_CLOSED });
    await store.put({ kind: "image", bytes: FIX.jpeg });
    assert.equal(count1, 1, "disposed view receives no further events");

    assert.equal((await view2.getBytes(ref)).size, FIX.png.byteLength, "sibling view still works after view1.dispose");
    await store.dispose();
    await expectCode({ promise: view2.get(ref), code: C.STORE_CLOSED });
    await expectCode({ promise: view2.stats(), code: C.STORE_CLOSED });
  });
});

test("forScope on disposed root handle fails 010", async () => {
  await withHarness({}, async ({ store }) => {
    await store.dispose();
    expectSyncCode({ run: () => store.forScope({ owner: "late" }), code: C.STORE_CLOSED });
  });
});

test("061 #54-03 derived handle cannot rebind owner: cross-owner read/list/stat/verify/export/release denied with state unchanged", async () => {
  await withHarness({}, async ({ store, dir }) => {
    const alice = store.forScope({ owner: "alice" });
    const aliceDoc = await alice.put({ kind: "document", bytes: FIX.pdf });
    await alice.retain({ ref: aliceDoc.ref, refKind: "message", refId: "a-msg-1" });
    await alice.retain({ ref: aliceDoc.ref, refKind: "session", refId: "a-sess-1" });
    const bob = store.forScope({ owner: "bob", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    await expectCode({ promise: bob.get(aliceDoc.ref), code: C.PERMISSION_DENIED });
    await expectCode({ promise: bob.getBytes(aliceDoc.ref), code: C.PERMISSION_DENIED });
    await expectCode({ promise: bob.stat(aliceDoc.ref), code: C.PERMISSION_DENIED });
    await expectCode({ promise: bob.verify({ ref: aliceDoc.ref }), code: C.PERMISSION_DENIED });
    assert.deepEqual(await bob.list(), []);
    expectSyncCode({ run: () => bob.forScope({ owner: "alice" }), code: C.INVALID_INPUT });
    assert.throws(() => bob.forScope({ owner: "alice" }), (e) => {
      assert.equal(e.message.includes("alice"), false);
      assert.equal(e.cause, undefined);
      return true;
    });
    const bobDerived = bob.forScope({});
    assert.notEqual(bobDerived, bob);
    await expectCode({ promise: bobDerived.get(aliceDoc.ref), code: C.PERMISSION_DENIED });
    const bobArchive = await exportText(bob);
    assert.equal(parseNdjson(bobArchive).filter((r) => r.type === "entry").length, 0, "bob export excludes alice document");
    assert.equal(bobArchive.includes(sha256Hex(FIX.pdf)), false);
    await expectCode({ promise: bobDerived.release({ ref: aliceDoc.ref, refKind: "session", refId: "a-sess-1" }), code: C.PERMISSION_DENIED });
    await bobDerived.release({ ref: aliceDoc.ref, refKind: "message", refId: "a-msg-1" });
    assert.equal((await store.stat(aliceDoc.ref)).usageCount, 2, "alice usages unchanged after bob release attempts");
    const owners = withRawDb({ dir }, (db) => db.all("SELECT owner, ref_kind AS rk FROM filestore_usage WHERE asset_id = ? ORDER BY ref_kind", [aliceDoc.ref]));
    assert.deepEqual(owners.map((r) => [r.owner, r.rk]), [["alice", "message"], ["alice", "session"]]);
    const rootAlice = store.forScope({ owner: "alice" });
    assert.equal((await rootAlice.getBytes(aliceDoc.ref)).size, FIX.pdf.byteLength, "root may assign owner explicitly");
    await rootAlice.release({ ref: aliceDoc.ref, refKind: "message", refId: "a-msg-1" });
    assert.equal((await store.stat(aliceDoc.ref)).usageCount, 1, "root-assigned owner handle can release that owner's usage");
  });
});

test("061 #54-03 multi-level derivation inherits owner and narrows monotonically", async () => {
  await withHarness({}, async ({ store, dir }) => {
    const alice = store.forScope({ owner: "alice" });
    const aliceDoc = await alice.put({ kind: "document", bytes: FIX.pdf });
    await alice.retain({ ref: aliceDoc.ref, refKind: "message", refId: "a-msg" });
    const b = store.forScope({ owner: "bob", scopeId: "scope-B", allowedKinds: ["image", "audio"], allowedRefKinds: ["message"], allowQuarantine: true, allowSweep: false });
    const b2 = b.forScope({ allowQuarantine: true });
    const b3 = b2.forScope({ allowedKinds: ["image"], allowQuarantine: true });
    expectSyncCode({ run: () => b3.forScope({ owner: "alice" }), code: C.INVALID_INPUT });
    for (const bad of [
      () => b3.forScope({ allowedKinds: ["image", "audio"] }),
      () => b3.forScope({ allowedKinds: ["document"] }),
      () => b3.forScope({ allowedRefKinds: ["message", "session"] }),
      () => b3.forScope({ allowSweep: true }),
      () => b2.forScope({ allowSweep: true }),
      () => b3.forScope({ scopeId: "scope-C" }),
    ]) expectSyncCode({ run: bad, code: C.PERMISSION_DENIED });
    await expectCode({ promise: b3.put({ kind: "audio", bytes: FIX.mp3Id3 }), code: C.PERMISSION_DENIED });
    const img = await b3.put({ kind: "image", bytes: FIX.png });
    const row = withRawDb({ dir }, (db) => db.get("SELECT owner, scope_id AS scope FROM filestore_asset WHERE id = ?", [img.ref]));
    assert.deepEqual([row.owner, row.scope], ["bob", "scope-B"], "owner and scopeId inherited through derivation chain");
    await expectCode({ promise: b3.get(aliceDoc.ref), code: C.PERMISSION_DENIED });
    assert.deepEqual(await b3.list(), [img.ref]);
    await expectCode({ promise: b3.release({ ref: aliceDoc.ref, refKind: "session", refId: "a-msg" }), code: C.PERMISSION_DENIED });
    await b3.release({ ref: aliceDoc.ref, refKind: "message", refId: "a-msg" });
    assert.equal((await store.stat(aliceDoc.ref)).usageCount, 1, "multi-level derived release cannot touch alice usage");
    await b3.quarantine({ ref: img.ref, reason: "retained permission" });
    assert.equal((await store.stat(img.ref)).quarantined, true);
  });
});

test("061 #54-03 permission narrowing matrix across all scope dimensions and parent handle unaffected", async () => {
  await withHarness({}, async ({ store }) => {
    const parent = store.forScope({ owner: "alice", allowedKinds: ["image", "audio"], allowedRefKinds: ["message", "session"], allowQuarantine: true, allowSweep: true });
    const child = parent.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"], allowQuarantine: false, allowSweep: false });
    const img = await child.put({ kind: "image", bytes: FIX.png });
    await expectCode({ promise: child.put({ kind: "audio", bytes: FIX.mp3Id3 }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: child.retain({ ref: img.ref, refKind: "session", refId: "s1" }), code: C.PERMISSION_DENIED });
    await child.retain({ ref: img.ref, refKind: "message", refId: "m1" });
    await expectCode({ promise: child.quarantine({ ref: img.ref, reason: "x" }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: child.sweep(), code: C.PERMISSION_DENIED });
    const retained = parent.forScope({ owner: "alice", allowQuarantine: true, allowSweep: true });
    const audio = await parent.put({ kind: "audio", bytes: FIX.mp3Id3 });
    await parent.retain({ ref: audio.ref, refKind: "session", refId: "s-parent" });
    assert.equal((await parent.sweep({ dryRun: true })).removedAssets, 0);
    assert.equal((await parent.getBytes(audio.ref)).size, FIX.mp3Id3.byteLength, "old parent handle keeps full rights after children derived");
    const own2 = await retained.put({ kind: "image", bytes: FIX.jpeg });
    await retained.quarantine({ ref: own2.ref, reason: "allowed" });
    assert.equal((await store.stat(own2.ref)).quarantined, true);
  });
});

test("061 #54-03 unrestricted root scope can narrow allowedKinds/refKinds and empty lists deny all", async () => {
  await withHarness({}, async ({ store }) => {
    const open = store.forScope({ owner: "alice" });
    const doc = await open.put({ kind: "document", bytes: FIX.pdf });
    await open.retain({ ref: doc.ref, refKind: "session", refId: "s1" });
    const bobDoc = await store.forScope({ owner: "bob" }).put({ kind: "document", bytes: FIX.pdf });
    const narrowed = open.forScope({ owner: "alice", allowedKinds: ["image"], allowedRefKinds: ["message"] });
    await expectCode({ promise: narrowed.put({ kind: "document", bytes: FIX.pdf }), code: C.PERMISSION_DENIED });
    const img = await narrowed.put({ kind: "image", bytes: FIX.png });
    await expectCode({ promise: narrowed.retain({ ref: img.ref, refKind: "session", refId: "s2" }), code: C.PERMISSION_DENIED });
    await narrowed.retain({ ref: img.ref, refKind: "message", refId: "m2" });
    assert.equal((await narrowed.getBytes(doc.ref)).size, FIX.pdf.byteLength, "own-owner asset stays visible");
    await expectCode({ promise: narrowed.get(bobDoc.ref), code: C.PERMISSION_DENIED });
    const none = open.forScope({ owner: "alice", allowedKinds: [], allowedRefKinds: [] });
    await expectCode({ promise: none.put({ kind: "image", bytes: FIX.png }), code: C.PERMISSION_DENIED });
    await expectCode({ promise: none.retain({ ref: doc.ref, refKind: "message", refId: "m3" }), code: C.PERMISSION_DENIED });
    assert.deepEqual(new Set(await none.list()), new Set([doc.ref, img.ref]), "empty allowedKinds still shows own-owner assets");
    const noneEntries = parseNdjson(await exportText(none)).filter((r) => r.type === "entry");
    assert.equal(noneEntries.length, 2);
    assert.ok(noneEntries.every((e) => e.usages.length === 0), "empty allowedRefKinds filters every usage from scoped export");
    const openDoc = await open.put({ kind: "document", bytes: FIX.pdf });
    await open.retain({ ref: openDoc.ref, refKind: "session", refId: "s-open" });
    assert.equal((await open.stat(openDoc.ref)).usageCount, 1, "old open handle unaffected by child narrowing");
  });
});

test("061 #54-03 derived scope validation rejects malformed owner/lists/flags and inherits omitted owner", async () => {
  await withHarness({}, async ({ store, dir }) => {
    expectSyncCode({ run: () => store.forScope({}), code: C.INVALID_INPUT });
    const parent = store.forScope({ owner: "carol", allowedKinds: ["image"] });
    const inherited = parent.forScope({});
    const img = await inherited.put({ kind: "image", bytes: FIX.png });
    const row = withRawDb({ dir }, (db) => db.get("SELECT owner FROM filestore_asset WHERE id = ?", [img.ref]));
    assert.equal(row.owner, "carol");
    for (const bad of [
      () => parent.forScope({ owner: "bad owner" }),
      () => parent.forScope({ owner: 123 }),
      () => parent.forScope({ allowedKinds: "image" }),
      () => parent.forScope({ allowedKinds: ["BAD"] }),
      () => parent.forScope({ allowedRefKinds: "message" }),
      () => parent.forScope({ allowQuarantine: "yes" }),
      () => parent.forScope({ allowSweep: 1 }),
      () => parent.forScope({ extra: true }),
    ]) expectSyncCode({ run: bad, code: C.INVALID_INPUT });
    expectSyncCode({ run: () => parent.forScope({ owner: "dave" }), code: C.INVALID_INPUT });
  });
});

test("061 #54-03 derived handle retains full own-asset lifecycle within narrowed rights", async () => {
  await withHarness({}, async ({ store }) => {
    const base = store.forScope({ owner: "erin", allowedKinds: ["image", "document"], allowedRefKinds: ["message", "session"] });
    const leaf = base.forScope({ allowedKinds: ["document"], allowedRefKinds: ["message"] });
    const { ref } = await leaf.put({ kind: "document", bytes: FIX.pdf, filename: "leaf.pdf", meta: { _v: 1 } });
    await leaf.retain({ ref, refKind: "message", refId: "m-leaf" });
    assert.equal((await leaf.stat(ref)).usageCount, 1);
    assert.equal((await leaf.getBytes(ref)).size, FIX.pdf.byteLength);
    assert.deepEqual(await leaf.list(), [ref]);
    assert.equal((await leaf.verify({ ref })).ok, true);
    await leaf.release({ ref, refKind: "message", refId: "m-leaf" });
    assert.equal((await leaf.stat(ref)).usageCount, 0);
    await expectCode({ promise: leaf.retain({ ref, refKind: "session", refId: "s-leaf" }), code: C.PERMISSION_DENIED });
  });
});
