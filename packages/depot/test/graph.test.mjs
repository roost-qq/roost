// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { applyCleanupPlan, cleanupPlanMatches, createGraph, why, findOrphans, planAutoremove, planCleanup, removeNodes } from "../src/index.ts";

function graphOf(input = {}) {
  return createGraph({
    explicit: input.explicit ?? [],
    pinned: input.pinned ?? [],
    edges: input.edges ?? [],
  });
}

test("createGraph defaults to empty arrays and copies its inputs", () => {
  const empty = createGraph();
  assert.deepEqual(empty, { explicit: [], pinned: [], edges: [] });

  const explicit = ["pack-echo"];
  const edges = [{ from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" }];
  const graph = createGraph({ explicit, pinned: ["pinned-mod"], edges });
  explicit.push("mutated");
  edges[0].range = "9.9.9";
  assert.deepEqual(graph.explicit, ["pack-echo"]);
  assert.deepEqual(graph.pinned, ["pinned-mod"]);
  assert.equal(graph.edges[0].range, "^1.0.0");
});

test("why returns the name itself for an explicit dependency", () => {
  const graph = graphOf({ explicit: ["pack-echo"] });
  assert.deepEqual(why(graph, "pack-echo"), ["pack-echo"]);
});

test("why returns a direct reference chain from an explicit root", () => {
  const graph = graphOf({
    explicit: ["pack-echo"],
    edges: [{ from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" }],
  });
  assert.deepEqual(why(graph, "adapter-qq-official"), ["pack-echo", "adapter-qq-official"]);
});

test("why follows multi-hop edges and picks a reachable root", () => {
  const graph = graphOf({
    explicit: ["pack-other", "pack-echo"],
    edges: [
      { from: "pack-other", to: "unrelated", range: "*" },
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
      { from: "adapter-qq-official", to: "transport-core", range: "~1.2.0" },
    ],
  });
  assert.deepEqual(why(graph, "transport-core"), ["pack-echo", "adapter-qq-official", "transport-core"]);
});

test("why returns an empty chain when nothing references the module", () => {
  const graph = graphOf({
    explicit: ["pack-echo"],
    pinned: ["pinned-mod"],
    edges: [{ from: "ghost", to: "orphan", range: "*" }],
  });
  assert.deepEqual(why(graph, "orphan"), []);
  assert.deepEqual(why(graph, "pinned-mod"), []);
  assert.deepEqual(why(graph, "unknown"), []);
});

test("why terminates on cycles and still finds reachable targets", () => {
  const graph = graphOf({
    explicit: ["root"],
    edges: [
      { from: "root", to: "a", range: "*" },
      { from: "a", to: "b", range: "*" },
      { from: "b", to: "a", range: "*" },
      { from: "b", to: "target", range: "*" },
    ],
  });
  assert.deepEqual(why(graph, "target"), ["root", "a", "b", "target"]);
  assert.deepEqual(why(graph, "missing"), []);
});

test("findOrphans lists sorted unreachable targets only", () => {
  const graph = graphOf({
    explicit: ["pack-echo"],
    edges: [
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
      { from: "ghost", to: "orphan-b", range: "*" },
      { from: "ghost", to: "orphan-a", range: "*" },
      { from: "orphan-a", to: "orphan-child", range: "*" },
    ],
  });
  assert.deepEqual(findOrphans(graph), ["orphan-a", "orphan-b", "orphan-child"]);
});

test("findOrphans protects explicit, pinned and still-referenced modules", () => {
  const graph = graphOf({
    explicit: ["pack-echo", "explicit-only"],
    pinned: ["pinned-mod"],
    edges: [
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
      { from: "pack-echo", to: "explicit-only", range: "*" },
      { from: "ghost", to: "pinned-mod", range: "*" },
    ],
  });
  assert.deepEqual(findOrphans(graph), []);
});

test("planAutoremove splits orphans from kept graph nodes", () => {
  const graph = graphOf({
    explicit: ["pack-echo"],
    pinned: ["pinned-mod"],
    edges: [
      { from: "pack-echo", to: "adapter-qq-official", range: "^1.0.0" },
      { from: "ghost", to: "orphan-a", range: "*" },
    ],
  });
  const plan = planAutoremove(graph);
  assert.deepEqual(plan.remove, ["orphan-a"]);
  assert.deepEqual(plan.keep, ["adapter-qq-official", "ghost", "pack-echo", "pinned-mod"]);
});

test("planCleanup removes expired entries unless they are in use", () => {
  const now = 1_000_000_000_000;
  const day = 86400000;
  const entries = [
    { name: "old-a", version: "0.1.0", createdAt: now - 31 * day },
    { name: "edge", version: "0.1.0", createdAt: now - 30 * day },
    { name: "fresh", version: "0.2.0", createdAt: now - 2 * day },
    { name: "old-in-use", version: "0.3.0", createdAt: now - 90 * day },
  ];
  assert.deepEqual(planCleanup(entries, { now, retentionDays: 30, inUse: ["old-in-use"] }), [
    { name: "old-a", version: "0.1.0", createdAt: now - 31 * day },
  ]);
  assert.deepEqual(planCleanup(entries, { now, retentionDays: 0 }), [
    { name: "old-a", version: "0.1.0", createdAt: now - 31 * day },
    { name: "edge", version: "0.1.0", createdAt: now - 30 * day },
    { name: "fresh", version: "0.2.0", createdAt: now - 2 * day },
    { name: "old-in-use", version: "0.3.0", createdAt: now - 90 * day },
  ]);
});

test("planCleanup never treats missing or non-numeric createdAt as expired", () => {
  const now = 1_000_000_000_000;
  const day = 86400000;
  const entries = [
    { name: "expired", version: "0.1.0", createdAt: now - 40 * day },
    { name: "missing-created", version: "0.2.0" },
    { name: "nan-created", version: "0.3.0", createdAt: Number.NaN },
    { name: "string-created", version: "0.4.0", createdAt: "0" },
  ];
  assert.deepEqual(planCleanup(entries, { now, retentionDays: 30 }), [
    { name: "expired", version: "0.1.0", createdAt: now - 40 * day },
  ]);
});

test("planCleanup carries createdAt so same name@version records stay distinguishable", () => {
  const now = 1_000_000_000_000;
  const day = 86400000;
  const expired = { name: "dup", version: "1.0.0", createdAt: now - 40 * day };
  const fresh = { name: "dup", version: "1.0.0", createdAt: now - 1 * day };
  assert.deepEqual(planCleanup([fresh, expired], { now, retentionDays: 30 }), [
    { name: "dup", version: "1.0.0", createdAt: expired.createdAt },
  ]);
});

test("applyCleanupPlan removes exactly the timestamp-identified entry when duplicates share name and version", () => {
  const expired = { name: "dup", version: "1.0.0", createdAt: 100 };
  const fresh = { name: "dup", version: "1.0.0", createdAt: 200 };
  const plan = [{ name: "dup", version: "1.0.0", createdAt: 100 }];
  // New record first in the lock: the stale name+version match must not remove it.
  const applied = applyCleanupPlan([fresh, expired], plan);
  assert.deepEqual(applied.removed, [expired]);
  assert.deepEqual(applied.kept, [fresh]);
  assert.equal(cleanupPlanMatches(plan, applied.removed), true);

  // Reverse order removes the same logical record.
  const reversed = applyCleanupPlan([expired, fresh], plan);
  assert.deepEqual(reversed.removed, [expired]);
  assert.deepEqual(reversed.kept, [fresh]);
});

test("applyCleanupPlan removes every duplicate when all copies share the same timestamp", () => {
  const first = { name: "dup", version: "1.0.0", createdAt: 100 };
  const second = { name: "dup", version: "1.0.0", createdAt: 100 };
  const plan = [
    { name: "dup", version: "1.0.0", createdAt: 100 },
    { name: "dup", version: "1.0.0", createdAt: 100 },
  ];
  const applied = applyCleanupPlan([first, second], plan);
  assert.deepEqual(applied.removed, [first, second]);
  assert.equal(cleanupPlanMatches(plan, applied.removed), true);

  // A single planned slot removes exactly one of the identical copies.
  const partial = applyCleanupPlan([first, second], [{ name: "dup", version: "1.0.0", createdAt: 100 }]);
  assert.equal(partial.removed.length, 1);
  assert.equal(cleanupPlanMatches([{ name: "dup", version: "1.0.0", createdAt: 100 }], partial.removed), true);
});

test("applyCleanupPlan keeps entries whose timestamp does not match the plan", () => {
  const entries = [
    { name: "mod", version: "1.0.0", createdAt: 100 },
    { name: "mod", version: "1.0.0", createdAt: 200 },
    { name: "mod", version: "1.0.0", createdAt: 300 },
  ];
  const applied = applyCleanupPlan(entries, [{ name: "mod", version: "1.0.0", createdAt: 200 }]);
  assert.deepEqual(applied.removed, [entries[1]]);
  assert.deepEqual(applied.kept, [entries[0], entries[2]]);
});

test("applyCleanupPlan and cleanupPlanMatches keep legacy name+version plans working", () => {
  const withoutStamp = { name: "legacy", version: "1.0.0" };
  const withStamp = { name: "legacy", version: "1.0.0", createdAt: 100 };
  const plan = [{ name: "legacy", version: "1.0.0" }];
  const applied = applyCleanupPlan([withoutStamp, withStamp], plan);
  assert.deepEqual(applied.removed, [withoutStamp]);
  assert.equal(cleanupPlanMatches(plan, applied.removed), true);
});

test("removeNodes prunes edges on both endpoints and keeps untouched edges", () => {
  const graph = graphOf({
    explicit: ["pack-echo", "removed-root"],
    pinned: ["pinned-mod", "removed-pin"],
    edges: [
      { from: "pack-echo", to: "adapter", range: "^1.0.0" },
      { from: "removed", to: "kept-dep", range: "*" },
      { from: "kept-dep", to: "removed", range: "*" },
      { from: "removed", to: "removed", range: "*" },
      { from: "removed-root", to: "kept-dep", range: "*" },
    ],
  });
  const next = removeNodes(graph, ["removed", "removed-root", "removed-pin"]);
  assert.deepEqual(next.explicit, ["pack-echo"]);
  assert.deepEqual(next.pinned, ["pinned-mod"]);
  assert.deepEqual(next.edges, [{ from: "pack-echo", to: "adapter", range: "^1.0.0" }]);
  assert.equal(graph.edges.length, 5, "input graph must not be mutated");
});
