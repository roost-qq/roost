// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ScenarioParseError,
  parseScenarioYaml,
  validateScenarioExpect,
} from "../src/index.ts";
import * as testKit from "@roost/test-kit";

const here = dirname(fileURLToPath(import.meta.url));
const examplePath = join(here, "..", "..", "..", "scenarios", "adapter-qq-official", "echo-private.scenario.yaml");

test("parseScenarioYaml parses the example scenario file", () => {
  const scenario = parseScenarioYaml(readFileSync(examplePath, "utf8"), "echo-private.scenario.yaml");
  assert.equal(scenario.id, "SC-ADAPTER-QQ-001");
  assert.equal(scenario.module, "adapter-qq-official");
  assert.equal(scenario.title, "私聊消息回显");
  assert.equal(scenario.given.platform, "qq-official");
  assert.equal(scenario.given.sessionType, "private");
  assert.equal(scenario.given.appId, "test-app");
  assert.deepEqual(scenario.given.modules, ["echo"]);
  assert.equal(scenario.when.length, 1);
  assert.deepEqual(scenario.when[0], {
    event: "message",
    type: "c2c",
    id: "m1",
    content: "hello",
    sender: "u1",
    channel: "g1",
  });
  assert.equal(scenario.expect.silent, false);
  assert.deepEqual(scenario.expect.replies, [
    {
      segments: [{ type: "text", text: "hello" }],
      channel: "g1",
    },
  ]);
});

test("parseScenarioYaml supports multiline blocks, comments, quotes and same-indent lists", () => {
  const yaml = `# leading comment
id: SC-PARSER-001 # trailing comment
module: demo
title: "quoted # not comment"
count: 3
ratio: 1.5
enabled: true
disabled: false
notes: |
  line one
  line two

  line four
items:
- alpha
- 'single ''quoted'''
- "double \\"quoted\\""
nested:
  key: value
  deep:
    - name: a
      value: 1
    - name: b
      value: 2
expect:
  silent: true
`;
  const parsed = parseScenarioYaml(yaml);
  assert.equal(parsed.id, "SC-PARSER-001");
  assert.equal(parsed.title, "quoted # not comment");
  assert.equal(parsed.count, 3);
  assert.equal(parsed.ratio, 1.5);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.disabled, false);
  assert.equal(parsed.notes, "line one\nline two\n\nline four\n");
  assert.deepEqual(parsed.items, ["alpha", "single 'quoted'", 'double "quoted"']);
  assert.deepEqual(parsed.nested, {
    key: "value",
    deep: [
      { name: "a", value: 1 },
      { name: "b", value: 2 },
    ],
  });
});

test("parseScenarioYaml reports readable errors with source and line number", () => {
  assert.throws(
    () => parseScenarioYaml('id: x\ntitle: "unterminated\n', "bad.yaml"),
    (error) => {
      assert.ok(error instanceof ScenarioParseError);
      assert.equal(error.line, 2);
      assert.match(error.message, /bad\.yaml:2: unterminated double-quoted string/);
      return true;
    },
  );
  assert.throws(
    () => parseScenarioYaml("id: x\nnot a mapping\n", "bad.yaml"),
    (error) => error instanceof ScenarioParseError && error.line === 2 && /expected key: value/.test(error.message),
  );
  assert.throws(
    () => parseScenarioYaml("id: x\n\tbad: indent\n"),
    (error) => error instanceof ScenarioParseError && error.line === 2 && /tabs/.test(error.message),
  );
});

test("test-kit re-exports the exact scenario-core symbols without duplicated parser logic", () => {
  assert.equal(testKit.ScenarioParseError, ScenarioParseError);
  assert.equal(testKit.parseScenarioYaml, parseScenarioYaml);
  assert.equal(testKit.validateScenarioExpect, validateScenarioExpect);
});

test("parseScenarioYaml rejects __proto__ mapping keys at any level without polluting prototypes", () => {
  for (const yaml of [
    "__proto__: polluted\nid: SC-PROTO\nexpect:\n  silent: true\n",
    'id: SC-PROTO\n"__proto__":\n  polluted: yes\nexpect:\n  silent: true\n',
    'id: SC-PROTO\ngiven:\n  modules:\n    - module: x\n      config:\n        "__proto__": bad\nexpect:\n  silent: true\n',
  ]) {
    assert.throws(
      () => parseScenarioYaml(yaml, "proto.yaml"),
      (error) => {
        assert.ok(error instanceof ScenarioParseError);
        assert.match(error.message, /proto\.yaml:\d+: forbidden mapping key "__proto__"/);
        return true;
      },
    );
  }
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal({}.polluted, undefined);
});

test("parseScenarioYaml bounds nesting depth and still accepts reasonable nesting", () => {
  const deepLines = ["id: SC-DEEP", "root:"];
  for (let level = 1; level <= 80; level += 1) {
    deepLines.push(`${"  ".repeat(level)}k${level}:`);
  }
  deepLines.push(`${"  ".repeat(81)}leaf: value`, "expect:", "  silent: true");
  assert.throws(
    () => parseScenarioYaml(deepLines.join("\n"), "deep.yaml"),
    (error) => error instanceof ScenarioParseError && /maximum nesting depth exceeded/.test(error.message),
  );

  const okLines = ["id: SC-OK-DEPTH", "root:"];
  for (let level = 1; level <= 10; level += 1) {
    okLines.push(`${"  ".repeat(level)}k${level}:`);
  }
  okLines.push(`${"  ".repeat(11)}leaf: value`, "expect:", "  silent: true");
  const parsed = parseScenarioYaml(okLines.join("\n"));
  assert.equal(parsed.expect.silent, true);
});

test("validateScenarioExpect is exported and enforces non-empty assertions", () => {
  assert.throws(() => validateScenarioExpect("SC-V", undefined), /at least one assertion/);
  assert.throws(() => validateScenarioExpect("SC-V", { silent: false }), /at least one assertion/);
  assert.deepEqual(validateScenarioExpect("SC-V", { silent: true }), { silent: true });
});
