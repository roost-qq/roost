// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {
  checkAccess,
  createGroupSwitchStore,
  groupSwitchKey,
  isAdmin,
  isOwner,
  isPrivileged,
  matchesIdentity,
} from "../src/index.ts";
import { createFakeKv, makeMessage, textMessage } from "./helpers.mjs";

const target = (platform, id) => ({ platform, id });
const actor = (id, platform = "qq-official") => ({ id, platform });
const switchTarget = (platform, botAccount, channelId) => ({ platform, botAccount, channelId });

test("identity matching supports platform:id and plain ids", () => {
  assert.equal(matchesIdentity(["qq-official:u1"], target("qq-official", "u1")), true);
  assert.equal(matchesIdentity(["qq-official:u1"], target("telegram", "u1")), false);
  assert.equal(matchesIdentity(["u1"], target("telegram", "u1")), true);
  assert.equal(matchesIdentity(["u1"], target("qq-official", "u2")), false);
  assert.equal(matchesIdentity([], target("qq-official", "u1")), false);
});

test("qualified platform:id entries never match raw ids from another platform", () => {
  assert.equal(matchesIdentity(["qq-official:u1"], target("web", "qq-official:u1")), false);
  assert.equal(matchesIdentity(["qq-official:u1"], target("telegram", "qq-official:u1")), false);
  assert.equal(matchesIdentity(["qq-official:u1"], target("qq-official", "u1")), true);
  assert.equal(matchesIdentity(["u1"], target("web", "u1")), true);
  assert.equal(matchesIdentity(["u1"], target("telegram", "u1")), true);
});

test("identity matching splits at the first colon and rejects malformed entries", () => {
  assert.equal(matchesIdentity(["qq-official:a:b"], target("qq-official", "a:b")), true);
  assert.equal(matchesIdentity(["qq-official:a:b"], target("qq-official", "a")), false);
  assert.equal(matchesIdentity(["qq-official:a:b"], target("a", "b")), false);
  assert.equal(matchesIdentity([":u1"], target("", "u1")), false);
  assert.equal(matchesIdentity(["qq-official:"], target("qq-official", "")), false);
  assert.equal(matchesIdentity([""], target("qq-official", "")), false);
  assert.equal(matchesIdentity([" U1"], target("qq-official", "u1")), false);
  assert.equal(matchesIdentity(["QQ-OFFICIAL:u1"], target("qq-official", "u1")), false);
});

test("owner/admin checks reject cross-platform raw id spoofing of qualified entries", () => {
  const access = { owners: ["qq-official:admin"], admins: ["qq-official:mod"] };
  assert.equal(isOwner({ id: "qq-official:admin", platform: "web" }, access), false);
  assert.equal(isAdmin({ id: "qq-official:mod", platform: "telegram" }, access), false);
  assert.equal(isPrivileged({ id: "qq-official:admin", platform: "web" }, access), false);
  assert.equal(isOwner({ id: "admin", platform: "qq-official" }, access), true);
  assert.equal(isAdmin({ id: "mod", platform: "qq-official" }, access), true);
});

test("access lists match qualified entries per platform for users and groups", () => {
  const webUser = makeMessage({ platform: "web", sender: { id: "qq-official:u1" } });
  assert.equal(checkAccess(webUser, { blacklist: { users: ["qq-official:u1"] } }).allowed, true);
  assert.deepEqual(checkAccess(makeMessage({ sender: { id: "u1" } }), { blacklist: { users: ["qq-official:u1"] } }), {
    allowed: false,
    reason: "blacklist-user",
  });
  const webGroup = makeMessage({ platform: "web", channel: { id: "qq-official:g1", type: "group" } });
  assert.equal(checkAccess(webGroup, { blacklist: { groups: ["qq-official:g1"] } }).allowed, true);
  assert.deepEqual(
    checkAccess(makeMessage({ channel: { id: "g1", type: "group" } }), { blacklist: { groups: ["qq-official:g1"] } }),
    { allowed: false, reason: "blacklist-group" },
  );
  assert.deepEqual(checkAccess(webUser, { whitelist: { users: ["qq-official:u1"] } }), {
    allowed: false,
    reason: "whitelist-user",
  });
});

test("owner/admin checks use configured lists, not sender.role", () => {
  const access = { owners: ["qq-official:owner1"], admins: ["admin1"] };
  assert.equal(isOwner(actor("owner1"), access), true);
  assert.equal(isOwner(actor("owner1", "telegram"), access), false);
  assert.equal(isAdmin(actor("admin1"), access), true);
  assert.equal(isPrivileged(actor("owner1"), access), true);
  assert.equal(isPrivileged(actor("admin1"), access), true);
  assert.equal(isPrivileged(actor("member1"), access), false);
  const spoofed = textMessage("/status", { sender: { id: "member1", role: "owner" } });
  assert.equal(isPrivileged(actor(spoofed.sender.id, spoofed.platform), access), false);
});

test("blacklist rejects users/groups and takes precedence over whitelist", () => {
  const user = makeMessage({ sender: { id: "u1" } });
  const group = makeMessage({ channel: { id: "g1", type: "group" }, sender: { id: "u1" } });
  assert.deepEqual(checkAccess(user, { blacklist: { users: ["u1"] }, whitelist: { users: ["u1"] } }), {
    allowed: false,
    reason: "blacklist-user",
  });
  assert.deepEqual(checkAccess(group, { blacklist: { groups: ["qq-official:g1"] } }), {
    allowed: false,
    reason: "blacklist-group",
  });
  assert.equal(checkAccess(makeMessage({ sender: { id: "u2" } }), { blacklist: { users: ["u1"] } }).allowed, true);
});

test("whitelist only applies when non-empty and groups only constrain group chats", () => {
  const user = makeMessage({ sender: { id: "u1" } });
  const group = makeMessage({ channel: { id: "g1", type: "group" }, sender: { id: "u1" } });
  assert.equal(checkAccess(user, { whitelist: {} }).allowed, true);
  assert.deepEqual(checkAccess(user, { whitelist: { users: ["u2"] } }), {
    allowed: false,
    reason: "whitelist-user",
  });
  assert.equal(checkAccess(user, { whitelist: { users: ["u1"] } }).allowed, true);
  assert.deepEqual(checkAccess(group, { whitelist: { groups: ["g2"] } }), {
    allowed: false,
    reason: "whitelist-group",
  });
  assert.equal(checkAccess(group, { whitelist: { groups: ["g1"] } }).allowed, true);
  assert.equal(checkAccess(user, { whitelist: { groups: ["g2"] } }).allowed, true);
});

test("group switch key format and in-memory fallback when storage.kv is missing", async () => {
  assert.equal(
    groupSwitchKey(switchTarget("qq-official", "app1", "g1")),
    'group-switch:v2:["qq-official","app1","g1"]',
  );
  const warnings = [];
  const store = createGroupSwitchStore({
    kv: () => undefined,
    namespace: "agent-command",
    defaultEnabled: true,
    warn: (event, fields) => warnings.push({ event, fields }),
  });
  const chat = switchTarget("qq-official", "app1", "g1");
  assert.equal(await store.isEnabled(chat), true);
  await store.setEnabled(chat, false);
  assert.equal(await store.isEnabled(chat), false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, "storage-fallback");
});

test("group switch persists through storage.kv across store instances and respects defaultEnabled", async () => {
  const kv = createFakeKv();
  const chat = switchTarget("qq-official", "app1", "g1");
  const first = createGroupSwitchStore({ kv: () => kv, namespace: "agent-command", defaultEnabled: false });
  assert.equal(await first.isEnabled(chat), false);
  await first.setEnabled(chat, true);
  const second = createGroupSwitchStore({ kv: () => kv, namespace: "agent-command", defaultEnabled: false });
  assert.equal(await second.isEnabled(chat), true);
  await second.setEnabled(chat, false);
  assert.equal(await first.isEnabled(chat), false);
});

test("group switch write failures throw without changing memory and reads fail closed", async () => {
  const warnings = [];
  const broken = {
    async get() {
      throw new Error("kv get failed");
    },
    async set() {
      throw new Error("kv set failed");
    },
    async delete() {
      return false;
    },
    async list() {
      return [];
    },
    async clear() {},
    async close() {},
  };
  const store = createGroupSwitchStore({
    kv: () => broken,
    namespace: "agent-command",
    defaultEnabled: true,
    warn: (event) => warnings.push(event),
  });
  const chat = switchTarget("qq-official", "app1", "g1");
  await assert.rejects(() => store.setEnabled(chat, false), /group switch persistence failed: kv set failed/);
  assert.equal(await store.isEnabled(chat), false);
  assert.deepEqual(warnings, ["storage-fallback"]);
});

test("setEnabled rejects on kv write failure and does not update in-memory state", async () => {
  const stored = new Map();
  let failSet = true;
  const kv = {
    async get(namespace, key) {
      return stored.get(`${namespace}\u001f${key}`);
    },
    async set(namespace, key, value) {
      if (failSet) throw new Error("disk full");
      stored.set(`${namespace}\u001f${key}`, value);
    },
  };
  const store = createGroupSwitchStore({ kv: () => kv, namespace: "agent-command", defaultEnabled: true });
  const chat = switchTarget("qq-official", "app1", "g1");
  await assert.rejects(() => store.setEnabled(chat, false), /group switch persistence failed: disk full/);
  assert.equal(await store.isEnabled(chat), true);
  failSet = false;
  await store.setEnabled(chat, false);
  assert.equal(stored.get('agent-command\u001fgroup-switch:v2:["qq-official","app1","g1"]'), "0");
  assert.equal(await store.isEnabled(chat), false);
});

test("isEnabled keeps last-known disabled state when kv reads fail", async () => {
  const kv = createFakeKv();
  const store = createGroupSwitchStore({ kv: () => kv, namespace: "agent-command", defaultEnabled: true });
  const chat = switchTarget("qq-official", "app1", "g1");
  await store.setEnabled(chat, false);
  kv.get = async () => {
    throw new Error("kv get failed");
  };
  assert.equal(await store.isEnabled(chat), false);
});

test("isEnabled fails closed and warns once when kv reads fail without last-known state", async () => {
  const warnings = [];
  const broken = {
    async get() {
      throw new Error("read down");
    },
    async set() {},
    async delete() {
      return false;
    },
    async list() {
      return [];
    },
    async clear() {},
    async close() {},
  };
  const store = createGroupSwitchStore({
    kv: () => broken,
    namespace: "agent-command",
    defaultEnabled: true,
    warn: (event, fields) => warnings.push({ event, fields }),
  });
  const chat = switchTarget("qq-official", "app1", "g1");
  assert.equal(await store.isEnabled(chat), false);
  assert.equal(await store.isEnabled(chat), false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].event, "storage-fallback");
  assert.equal(warnings[0].fields.reason, "read down");
});

test("group switch without kv keeps in-memory fallback and defaultEnabled false stays closed", async () => {
  const warnings = [];
  const store = createGroupSwitchStore({
    kv: () => undefined,
    namespace: "agent-command",
    defaultEnabled: false,
    warn: (event) => warnings.push(event),
  });
  const chat = switchTarget("qq-official", "app1", "g2");
  assert.equal(await store.isEnabled(chat), false);
  await store.setEnabled(chat, true);
  assert.equal(await store.isEnabled(chat), true);
  assert.deepEqual(warnings, ["storage-fallback"]);
});
