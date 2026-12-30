// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { trimWindow } from "../src/index.ts";

function entry(seq, role, content) {
  return { id: `id-${seq}`, scopeId: "s", seq, role, content, at: seq };
}

test("trimWindow keeps system entries at the head outside budgets", () => {
  const entries = [
    entry(1, "system", "sys-1"),
    entry(2, "system", "sys-2"),
    entry(3, "user", "one"),
    entry(4, "assistant", "two"),
    entry(5, "user", "three"),
  ];
  const result = trimWindow(entries, { maxMessages: 2, maxChars: 8 });
  assert.deepEqual(result.map((item) => item.seq), [1, 2, 4, 5]);
  assert.equal(trimWindow(entries, { includeSystem: false }).some((item) => item.role === "system"), false);
  assert.deepEqual(trimWindow(entries, { maxMessages: 0 }).map((item) => item.seq), [1, 2]);
});

test("trimWindow respects maxMessages and zero budgets", () => {
  const entries = [entry(1, "user", "a"), entry(2, "assistant", "b"), entry(3, "user", "c")];
  assert.deepEqual(trimWindow(entries, { maxMessages: 2 }).map((item) => item.seq), [2, 3]);
  assert.deepEqual(trimWindow(entries, { maxMessages: 1 }).map((item) => item.seq), [3]);
  assert.deepEqual(trimWindow(entries, { maxMessages: 0 }), []);
  assert.deepEqual(trimWindow(entries, { maxChars: 0 }), []);
  assert.deepEqual(trimWindow([], { maxMessages: 3 }), []);
});

test("trimWindow applies maxChars from newest backwards and keeps the newest message", () => {
  const entries = [
    entry(1, "user", "aaaa"),
    entry(2, "assistant", "bb"),
    entry(3, "user", "ccc"),
  ];
  assert.deepEqual(trimWindow(entries, { maxChars: 5 }).map((item) => item.seq), [2, 3]);
  assert.deepEqual(trimWindow(entries, { maxChars: 2 }).map((item) => item.seq), [3]);
  const huge = [entry(1, "user", "1234567890")];
  assert.deepEqual(trimWindow(huge, { maxChars: 3 }).map((item) => item.seq), [1]);
});

test("trimWindow combines budgets, ignores negative budgets and preserves seq order", () => {
  const entries = [
    entry(1, "system", "s"),
    entry(2, "user", "abcd"),
    entry(3, "assistant", "efgh"),
    entry(4, "user", "ij"),
  ];
  assert.deepEqual(trimWindow(entries, { maxMessages: 2, maxChars: 100 }).map((item) => item.seq), [1, 3, 4]);
  assert.deepEqual(trimWindow(entries, { maxMessages: 3, maxChars: 4 }).map((item) => item.seq), [1, 4]);
  assert.deepEqual(trimWindow(entries, { maxMessages: -1 }).map((item) => item.seq), [1]);
  assert.deepEqual(trimWindow(entries, { maxMessages: Number.NaN }).map((item) => item.seq), [1]);
  assert.deepEqual(trimWindow(entries).map((item) => item.seq), [1, 2, 3, 4]);
});
