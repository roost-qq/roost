// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { decodeKey, encodeKey, matchesIdentity, parseIdentity } from "../src/index.ts";

test("parseIdentity parses qualified identities on the first colon", () => {
  assert.deepEqual(parseIdentity("qq-official:u1"), {
    kind: "qualified",
    platform: "qq-official",
    id: "u1",
  });
  assert.deepEqual(parseIdentity("qq-official:group:u1"), {
    kind: "qualified",
    platform: "qq-official",
    id: "group:u1",
  });
});

test("parseIdentity treats colon-free non-empty entries as raw ids", () => {
  assert.deepEqual(parseIdentity("u1"), { kind: "raw", id: "u1" });
  assert.deepEqual(parseIdentity("a b"), { kind: "raw", id: "a b" });
});

test("parseIdentity rejects empty and malformed entries", () => {
  assert.equal(parseIdentity(""), undefined);
  assert.equal(parseIdentity(":u1"), undefined);
  assert.equal(parseIdentity("qq-official:"), undefined);
  assert.equal(parseIdentity(":"), undefined);
  for (const bad of [undefined, null, 42, {}, [], () => "x"]) {
    assert.equal(parseIdentity(bad), undefined);
  }
});

test("parseIdentity does not trim or case-fold", () => {
  assert.deepEqual(parseIdentity(" QQ-Official: U1 "), {
    kind: "qualified",
    platform: " QQ-Official",
    id: " U1 ",
  });
  assert.notDeepEqual(parseIdentity("QQ-Official:U1"), parseIdentity("qq-official:u1"));
  assert.deepEqual(parseIdentity(" "), { kind: "raw", id: " " });
});

test("matchesIdentity requires exact platform and id for qualified entries", () => {
  const target = { platform: "qq-official", id: "u1" };
  assert.equal(matchesIdentity("qq-official:u1", target), true);
  assert.equal(matchesIdentity("qq-official:u2", target), false);
  assert.equal(matchesIdentity("dsh:u1", target), false);
  assert.equal(matchesIdentity("qq-official:u1:extra", target), false);
  assert.equal(matchesIdentity("qq-official:group:u1", { platform: "qq-official", id: "group:u1" }), true);
});

test("matchesIdentity rejects cross-platform spoofing of raw ids", () => {
  assert.equal(matchesIdentity("u1", { platform: "qq-official", id: "u1" }), true);
  assert.equal(matchesIdentity("u1", { platform: "dsh", id: "u1" }), true);
  assert.equal(matchesIdentity("qq-official:u1", { platform: "dsh", id: "u1" }), false);
  assert.equal(matchesIdentity("dsh:u1", { platform: "qq-official", id: "u1" }), false);
  // A qualified entry must never fall back to comparing against target.id.
  assert.equal(matchesIdentity("qq-official:u1", { platform: "dsh", id: "qq-official:u1" }), false);
  assert.equal(matchesIdentity("qq-official:u1", { platform: "", id: "u1" }), false);
});

test("matchesIdentity defaults to deny for malformed entries and empty targets", () => {
  const target = { platform: "qq-official", id: "u1" };
  for (const entry of ["", ":u1", "qq-official:", ":", undefined, null, 7]) {
    assert.equal(matchesIdentity(entry, target), false);
  }
  assert.equal(matchesIdentity("qq-official:u1", { platform: "qq-official", id: "" }), false);
  assert.equal(matchesIdentity("u1", { platform: "qq-official", id: "" }), false);
  assert.equal(matchesIdentity("u1", { platform: "", id: "" }), false);
  assert.equal(matchesIdentity("u1", undefined), false);
  assert.equal(matchesIdentity("u1", { platform: "qq-official", id: "U1" }), false);
  assert.equal(matchesIdentity("u1", { platform: "qq-official", id: "u1 " }), false);
});

test("encodeKey/decodeKey round-trip arbitrary part lists", () => {
  const cases = [
    [],
    [""],
    ["", ""],
    ["a", "b"],
    ["a:b", "c"],
    ["a", "b:c"],
    ["qq-official", "bot-1", "group", "g:1"],
    ["\u0000", "\u001f", "\u007f"],
    ['quote " and \\ backslash', "line\nbreak"],
    ["中文", "emoji 😀", "tab\t"],
    ["\ud800", "\udfff", "\ud83d\ude00"],
    ["a", "b", "c"],
  ];
  for (const parts of cases) {
    const key = encodeKey(parts);
    assert.equal(typeof key, "string");
    assert.equal(key.isWellFormed(), true);
    assert.deepEqual(decodeKey(key), parts);
  }
});

test("encodeKey produces distinct keys for separator, control and boundary collisions", () => {
  const groups = [
    [["a", "b:c"], ["a:b", "c"], ["a", "b", "c"], ["a:b:c"]],
    [["a\u001fb", "c"], ["a", "b\u001fc"], ["a\u001f", "b", "c"]],
    [["a\u0000b"], ["a", "b"], ["a\u0000", "b"]],
    [["a\\", "b"], ["a\\\\", "b"], ['a"', "b"]],
    [[""], [], ["", ""], ["", "", ""]],
    [["\ud800"], ["\ufffd"], ["\\ud800"]],
  ];
  for (const partsList of groups) {
    const keys = partsList.map((parts) => encodeKey(parts));
    assert.equal(new Set(keys).size, keys.length);
  }
  const all = groups.flatMap((partsList) => partsList.map((parts) => encodeKey(parts)));
  assert.equal(new Set(all).size, all.length);
});

test("encodeKey rejects non-string parts with an explicit TypeError", () => {
  assert.throws(() => encodeKey(["a", 1]), TypeError);
  assert.throws(() => encodeKey([null]), TypeError);
  assert.throws(() => encodeKey("a:b"), TypeError);
  assert.throws(() => encodeKey(undefined), TypeError);
});

test("decodeKey rejects non-strings, invalid JSON and non-string arrays", () => {
  for (const bad of [undefined, null, 42, "", "not json", "{}", "null", "true", '"a"', "[1]", '["a",null]', "[[\"a\"]]"]) {
    assert.equal(decodeKey(bad), undefined);
  }
});

test("resolveScopeId emits structured v2 ids alongside new key helpers", async () => {
  const { decodeScopeId, resolveScopeId } = await import("../src/index.ts");
  const scope = resolveScopeId({
    platform: "qq-official",
    botAccount: "bot-1",
    container: { kind: "group", id: "g1" },
  });
  assert.match(scope, /^scp2_[A-Za-z0-9_-]+$/);
  assert.equal(scope, "scp2_WyJzY3AyIiwicXEtb2ZmaWNpYWwiLCJib3QtMSIsImdyb3VwIiwiZzEiXQ");
  assert.deepEqual(decodeScopeId(scope), {
    platform: "qq-official",
    botAccount: "bot-1",
    kind: "group",
    tail: ["g1"],
  });
  assert.equal(decodeScopeId("scp_c2NwMR9xcS1vZmZpY2lhbB9ib3QtMR9ncm91cB9nMQ"), undefined);
});
