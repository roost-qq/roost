// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseScenarioYaml, runScenario, validateScenarioExpect } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const scenariosDir = join(here, "..", "..", "..", "scenarios", "adapter-qq-official");

test("parseScenarioYaml rejects missing, empty, malformed or non-asserting expect blocks", () => {
  assert.throws(
    () => parseScenarioYaml("id: SC-EMPTY-1\nwhen: []\n"),
    /scenario SC-EMPTY-1: expect must contain at least one assertion/,
  );
  assert.throws(
    () => parseScenarioYaml("id: SC-EMPTY-2\nexpect: {}\n"),
    /scenario SC-EMPTY-2: expect must contain at least one assertion/,
  );
  assert.throws(
    () => parseScenarioYaml("id: SC-EMPTY-3\nexpect: []\n"),
    /scenario SC-EMPTY-3: expect must be an object/,
  );
  assert.throws(
    () => parseScenarioYaml("id: SC-EMPTY-4\nexpect:\n  replies: []\n"),
    /scenario SC-EMPTY-4: expect must contain at least one assertion/,
  );
  assert.throws(
    () => parseScenarioYaml("id: SC-EMPTY-5\nexpect:\n  silent: false\n"),
    /scenario SC-EMPTY-5: expect must contain at least one assertion/,
  );
  assert.throws(
    () => parseScenarioYaml('id: SC-EMPTY-6\nexpect:\n  silent: "true"\n'),
    /scenario SC-EMPTY-6: expect.silent must be a boolean/,
  );
  assert.throws(
    () => parseScenarioYaml("id: SC-EMPTY-7\nexpect:\n  replies: nope\n"),
    /scenario SC-EMPTY-7: expect.replies must be a list/,
  );
});

test("runScenario rejects empty or non-asserting expect with the scenario id", async () => {
  const base = { id: "SC-REJECT", when: [], given: {} };
  await assert.rejects(() => runScenario(base), /scenario SC-REJECT: expect must contain at least one assertion/);
  await assert.rejects(
    () => runScenario({ ...base, expect: {} }),
    /scenario SC-REJECT: expect must contain at least one assertion/,
  );
  await assert.rejects(
    () => runScenario({ ...base, expect: { silent: false } }),
    /scenario SC-REJECT: expect must contain at least one assertion/,
  );
  await assert.rejects(
    () => runScenario({ ...base, expect: { replies: [], silent: false } }),
    /scenario SC-REJECT: expect must contain at least one assertion/,
  );
  await assert.rejects(
    () => runScenario({ ...base, expect: { silent: "yes" } }),
    /scenario SC-REJECT: expect.silent must be a boolean/,
  );
  await assert.rejects(
    () => runScenario({ ...base, expect: { replies: "nope" } }),
    /scenario SC-REJECT: expect.replies must be a list/,
  );
});

test("runScenario accepts silent:true and non-empty replies", async () => {
  const silent = await runScenario({ id: "SC-OK-1", when: [], expect: { silent: true } });
  assert.equal(silent.ok, true);

  const replies = await runScenario({
    id: "SC-OK-2",
    when: [],
    expect: { silent: false, replies: [{ channel: "c1" }] },
  });
  assert.equal(replies.ok, false);
  assert.equal(replies.diff[0].kind, "missing");

  const plain = await runScenario({
    id: "SC-OK-3",
    when: [],
    expect: { replies: [{ channel: "c1" }] },
  });
  assert.equal(plain.ok, false);
  assert.equal(plain.diff[0].kind, "missing");
});

test("validateScenarioExpect enforces the assertion contract directly", () => {
  assert.throws(() => validateScenarioExpect("SC-DIRECT", undefined), /expect must contain at least one assertion/);
  assert.throws(() => validateScenarioExpect("SC-DIRECT", null), /expect must be an object/);
  assert.throws(() => validateScenarioExpect("SC-DIRECT", { replies: [] }), /at least one assertion/);
  assert.deepEqual(validateScenarioExpect("SC-DIRECT", { silent: true }), { silent: true });
  assert.deepEqual(validateScenarioExpect("SC-DIRECT", { silent: false, replies: [{ text: "x" }] }), {
    silent: false,
    replies: [{ text: "x" }],
  });
});

test("all existing scenario files remain valid under strict expect validation", () => {
  const files = readdirSync(scenariosDir).filter((name) => name.endsWith(".yaml"));
  assert.equal(files.length, 7);
  for (const file of files) {
    const scenario = parseScenarioYaml(readFileSync(join(scenariosDir, file), "utf8"), file);
    assert.ok(scenario.expect, file);
  }
});
