// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { appendInput, expectRejects, openRaw, openServiceDirect, withTempDir } from "./helpers.mjs";

const DAY = 86_400_000;
const UNLIMITED = { retentionDays: 0, maxEntries: 0, maxBytes: 0 };

async function seedThenReopen(dir, policy, seed) {
  const first = openServiceDirect(dir, {}, UNLIMITED);
  try {
    await seed(first.service);
  } finally {
    await first.cleanup();
  }
  return openServiceDirect(dir, {}, policy);
}

test("stats report count, UTF-8 byte estimate, scope count and time span", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, { retentionDays: 0 });
    try {
      assert.deepEqual(await service.stats(), {
        scopeId: null,
        count: 0,
        bytes: 0,
        scopes: 0,
        firstAt: null,
        lastAt: null,
        searchMode: "fts5",
      });
      await service.append(appendInput({ scopeId: "scope-a", content: "你好", createdAt: 1000 }));
      await service.append(appendInput({ scopeId: "scope-a", content: "abc", createdAt: 3000 }));
      await service.append(appendInput({ scopeId: "scope-b", content: "world", createdAt: 2000 }));
      const global = await service.stats();
      assert.equal(global.scopeId, null);
      assert.equal(global.count, 3);
      assert.equal(global.bytes, 6 + 3 + 5);
      assert.equal(global.scopes, 2);
      assert.equal(global.firstAt, 1000);
      assert.equal(global.lastAt, 3000);
      const scoped = await service.stats({ scopeId: "scope-a" });
      assert.equal(scoped.scopeId, "scope-a");
      assert.equal(scoped.count, 2);
      assert.equal(scoped.bytes, 9);
      assert.equal(scoped.scopes, 1);
      assert.equal(scoped.firstAt, 1000);
      assert.equal(scoped.lastAt, 3000);
      const empty = await service.stats({ scopeId: "scope-missing" });
      assert.equal(empty.count, 0);
      assert.equal(empty.scopes, 0);
      assert.equal(empty.firstAt, null);
      assert.equal(empty.lastAt, null);
      await expectRejects(service.stats({ scopeId: "" }), /scopeId/);
    } finally {
      await cleanup();
    }
  });
});

test("sweep dryRun reports age expiry without deleting; real sweep removes old rows and FTS entries", async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    const reopened = await seedThenReopen(dir, { retentionDays: 10, maxEntries: 0, maxBytes: 0 }, async (service) => {
      await service.append(
        appendInput({
          scopeId: "scope-a",
          externalId: "old",
          content: "oldtoken",
          createdAt: now - 11 * DAY,
          attachments: [{ kind: "image", filename: "old.png" }],
        }),
      );
      await service.append(appendInput({ scopeId: "scope-a", externalId: "new", content: "newtoken", createdAt: now - 1 * DAY }));
    });
    const { service, cleanup, db } = reopened;
    try {
      const preview = await service.sweep({ dryRun: true });
      assert.equal(preview.dryRun, true);
      assert.equal(preview.removedMessages, 1);
      assert.equal(preview.removedAttachments, 1);
      assert.equal(preview.expiredByAge, 1);
      assert.equal(preview.trimmedByEntries, 0);
      assert.equal(preview.trimmedByBytes, 0);
      assert.equal(preview.freedBytes, 8);
      assert.equal((await service.stats()).count, 2);
      assert.equal((await service.search({ scopeId: "scope-a", query: "oldtoken" })).length, 1);

      const real = await service.sweep();
      assert.equal(real.dryRun, false);
      assert.equal(real.removedMessages, 1);
      assert.equal(real.removedAttachments, 1);
      assert.equal(real.expiredByAge, 1);
      assert.equal((await service.stats()).count, 1);
      assert.equal((await service.search({ scopeId: "scope-a", query: "oldtoken" })).length, 0);
      assert.equal((await service.search({ scopeId: "scope-a", query: "newtoken" })).length, 1);
      assert.equal(db.get("SELECT COUNT(*) AS count FROM messages").count, 1);
      assert.equal(db.get("SELECT COUNT(*) AS count FROM message_attachments").count, 0);
      assert.equal(db.get("SELECT COUNT(*) AS count FROM messages_fts").count, 1);
      const again = await service.sweep();
      assert.equal(again.removedMessages, 0);
      await expectRejects(service.sweep({ dryRun: "yes" }), /dryRun/);
    } finally {
      await cleanup();
    }
  });
});

test("zero values disable age, entry and byte quotas", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, UNLIMITED);
    try {
      const old = Date.now() - 1000 * DAY;
      for (let index = 0; index < 5; index += 1) {
        await service.append(appendInput({ content: `row-${index}-${"x".repeat(50)}`, createdAt: old + index }));
      }
      const result = await service.sweep();
      assert.equal(result.removedMessages, 0);
      assert.equal(result.expiredByAge, 0);
      assert.equal(result.trimmedByEntries, 0);
      assert.equal(result.trimmedByBytes, 0);
      assert.equal((await service.stats()).count, 5);
    } finally {
      await cleanup();
    }
  });
});

test("sweep maxEntries evicts oldest by createdAt then seq", async () => {
  await withTempDir(async (dir) => {
    const reopened = await seedThenReopen(dir, { retentionDays: 0, maxEntries: 2, maxBytes: 0 }, async (service) => {
      await service.append(appendInput({ externalId: "c30", content: "a", createdAt: 30 }));
      await service.append(appendInput({ externalId: "c10", content: "b", createdAt: 10 }));
      await service.append(appendInput({ externalId: "c20-first", content: "c", createdAt: 20 }));
      await service.append(appendInput({ externalId: "c20-second", content: "d", createdAt: 20 }));
    });
    try {
      const preview = await reopened.service.sweep({ dryRun: true });
      assert.equal(preview.trimmedByEntries, 2);
      assert.equal(preview.removedMessages, 2);
      const result = await reopened.service.sweep();
      assert.equal(result.trimmedByEntries, 2);
      assert.equal(result.removedMessages, 2);
      const remaining = (await reopened.service.list({ scopeId: "scope-a" })).map((entry) => entry.externalId).sort();
      assert.deepEqual(remaining, ["c20-second", "c30"]);
    } finally {
      await reopened.cleanup();
    }
  });
});

test("sweep maxBytes evicts oldest rows until under the byte quota", async () => {
  await withTempDir(async (dir) => {
    const reopened = await seedThenReopen(dir, { retentionDays: 0, maxEntries: 0, maxBytes: 12 }, async (service) => {
      await service.append(appendInput({ externalId: "b1", content: "aaaaaa", createdAt: 1 }));
      await service.append(appendInput({ externalId: "b2", content: "bbbbbb", createdAt: 2 }));
      await service.append(appendInput({ externalId: "b3", content: "cccccc", createdAt: 3 }));
    });
    try {
      assert.equal((await reopened.service.stats()).bytes, 18);
      const preview = await reopened.service.sweep({ dryRun: true });
      assert.equal(preview.trimmedByBytes, 1);
      assert.equal(preview.freedBytes, 6);
      assert.equal((await reopened.service.stats()).count, 3);
      const result = await reopened.service.sweep();
      assert.equal(result.trimmedByBytes, 1);
      assert.equal(result.removedMessages, 1);
      assert.equal(result.freedBytes, 6);
      assert.equal((await reopened.service.stats()).bytes, 12);
      assert.deepEqual((await reopened.service.list({ scopeId: "scope-a" })).map((e) => e.externalId).sort(), ["b2", "b3"]);
    } finally {
      await reopened.cleanup();
    }
  });
});

test("combined sweep reports disjoint age, entry and byte removals", async () => {
  await withTempDir(async (dir) => {
    const now = Date.now();
    const reopened = await seedThenReopen(dir, { retentionDays: 1, maxEntries: 3, maxBytes: 10 }, async (service) => {
      await service.append(appendInput({ externalId: "old", content: "old", createdAt: now - 3 * DAY }));
      await service.append(appendInput({ externalId: "r1", content: "1111", createdAt: now - 1000 }));
      await service.append(appendInput({ externalId: "r2", content: "2222", createdAt: now - 900 }));
      await service.append(appendInput({ externalId: "r3", content: "3333", createdAt: now - 800 }));
      await service.append(appendInput({ externalId: "r4", content: "4444", createdAt: now - 700 }));
    });
    try {
      const preview = await reopened.service.sweep({ dryRun: true });
      assert.equal(preview.expiredByAge, 1);
      assert.equal(preview.trimmedByEntries, 1);
      assert.equal(preview.trimmedByBytes, 1);
      assert.equal(preview.removedMessages, 3);
      assert.equal(preview.freedBytes, 3 + 4 + 4);
      const result = await reopened.service.sweep();
      assert.deepEqual({ ...result, dryRun: true }, preview);
      assert.equal((await reopened.service.stats()).count, 2);
      assert.deepEqual((await reopened.service.list({ scopeId: "scope-a" })).map((e) => e.externalId).sort(), ["r3", "r4"]);
    } finally {
      await reopened.cleanup();
    }
  });
});

test("append enforces age, entry and byte quotas incrementally and keeps FTS in sync", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir, {}, { retentionDays: 2, maxEntries: 2, maxBytes: 1000 });
    try {
      const now = Date.now();
      await service.append(appendInput({ externalId: "expired", content: "expired-token", createdAt: now - 5 * DAY }));
      assert.equal((await service.stats()).count, 0);
      await service.append(appendInput({ externalId: "keep1", content: "keep-token-1", createdAt: now - 1000 }));
      await service.append(appendInput({ externalId: "keep2", content: "keep-token-2", createdAt: now - 900 }));
      await service.append(appendInput({ externalId: "keep3", content: "keep-token-3", createdAt: now - 800 }));
      const list = await service.list({ scopeId: "scope-a" });
      assert.deepEqual(list.map((e) => e.externalId), ["keep3", "keep2"]);
      assert.equal((await service.search({ scopeId: "scope-a", query: "keep-token-1" })).length, 0);
      assert.equal((await service.search({ scopeId: "scope-a", query: "expired-token" })).length, 0);
      assert.equal((await service.search({ scopeId: "scope-a", query: "keep-token" })).length, 2);
    } finally {
      await cleanup();
    }
    const bytes = openServiceDirect(dir, {}, { retentionDays: 0, maxEntries: 0, maxBytes: 8 });
    try {
      await bytes.service.deleteScope("scope-a");
      await bytes.service.append(appendInput({ externalId: "x1", content: "123456" }));
      await bytes.service.append(appendInput({ externalId: "x2", content: "abcdef" }));
      const left = await bytes.service.list({ scopeId: "scope-a" });
      assert.deepEqual(left.map((e) => e.externalId), ["x2"]);
      assert.equal((await bytes.service.search({ scopeId: "scope-a", query: "123456" })).length, 0);
    } finally {
      await bytes.cleanup();
    }
  });
});

test("privacy deletion returns attachment counts and is idempotent on empty scopes", async () => {
  await withTempDir(async (dir) => {
    const { service, cleanup } = openServiceDirect(dir);
    try {
      const first = await service.append(
        appendInput({
          scopeId: "scope-del",
          externalId: "d1",
          content: "delete me",
          attachments: [{ kind: "image", filename: "x.png" }, { kind: "file", filename: "y.txt" }],
        }),
      );
      assert.deepEqual(await service.deleteScope("scope-missing"), {
        scopeId: "scope-missing",
        deletedMessages: 0,
        deletedAttachments: 0,
      });
      const deleted = await service.deleteScope("scope-del");
      assert.equal(deleted.deletedMessages, 1);
      assert.equal(deleted.deletedAttachments, 2);
      assert.equal(await service.deleteMessage(first.entry.id), false);
      const again = await service.deleteScope("scope-del");
      assert.equal(again.deletedMessages, 0);
    } finally {
      await cleanup();
    }
  });
});
