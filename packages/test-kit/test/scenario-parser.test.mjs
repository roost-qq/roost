// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ScenarioParseError, parseScenarioYaml } from "../src/index.ts";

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
