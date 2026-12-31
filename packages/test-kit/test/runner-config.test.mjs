// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { parseScenarioYaml, parseModuleEntries, runScenario } from "../src/index.ts";

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function captureFactory(name, seen) {
  return (input) => {
    seen.push(input);
    return { name, apply() {} };
  };
}

test("parseModuleEntries keeps module/name aliases and preserves config scalar, object and missing", () => {
  const config = { mode: "strict", list: [1, { x: true }] };
  const specs = parseModuleEntries({
    id: "SC-MOD-1",
    value: [
      "echo",
      { module: "agent-command", config },
      { name: "aliased", config: "scalar-text" },
      { module: "num", config: 42 },
      { name: "bool", config: false },
      { module: "null-cfg", config: null },
      { module: "undef-cfg", config: undefined },
      { module: "no-cfg" },
    ],
  });
  assert.deepEqual(specs.map((s) => s.name), ["echo", "agent-command", "aliased", "num", "bool", "null-cfg", "undef-cfg", "no-cfg"]);
  assert.equal(specs[0].config, undefined);
  assert.equal(specs[1].config, config);
  assert.equal(specs[2].config, "scalar-text");
  assert.equal(specs[3].config, 42);
  assert.equal(specs[4].config, false);
  assert.equal(specs[5].config, null);
  assert.equal(specs[6].config, undefined);
  assert.equal(specs[7].config, undefined);
  assert.deepEqual(parseModuleEntries({ id: "SC-EMPTY", value: undefined }), []);
});

test("runScenario forwards module config to sync/async factories without mutating caller objects", async () => {
  const seen = [];
  const frozenConfig = deepFreeze({ llm: { script: [{ content: "hi" }] }, flag: true });
  const modules = {
    syncMod: captureFactory("syncMod", seen),
    asyncMod: async (input) => {
      seen.push(input);
      return { name: "asyncMod", apply() {} };
    },
    strMod: captureFactory("strMod", seen),
  };
  const result = await runScenario(
    {
      id: "SC-CFG-PASS",
      given: {
        appId: "app-custom",
        modules: [
          { module: "syncMod", config: frozenConfig },
          { name: "asyncMod", config: "mode-b" },
          "strMod",
        ],
      },
      when: [],
      expect: { silent: true },
    },
    { modules },
  );
  assert.equal(result.ok, true);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].appId, "app-custom");
  assert.equal(typeof seen[0].now, "function");
  assert.equal(seen[0].config, frozenConfig);
  assert.equal(seen[1].config, "mode-b");
  assert.equal(seen[2].config, undefined);
  assert.deepEqual(frozenConfig, { llm: { script: [{ content: "hi" }] }, flag: true });
  assert.ok(Object.isFrozen(frozenConfig.llm.script[0]));
});

test("module entry malformed shapes and fields are rejected with readable scenario errors", async () => {
  const badEntries = [42, null, true, ["echo"], {}, { module: "" }, { name: "  " }, { module: 7 }, { name: null }, { module: "x", extra: 1 }];
  for (const entry of badEntries) {
    assert.throws(() => parseModuleEntries({ value: [entry], id: "SC-BAD-M" }), /scenario SC-BAD-M: /, JSON.stringify(entry));
  }
  await assert.rejects(
    () => runScenario({ id: "SC-BAD-LIST", given: { modules: "echo" }, expect: { silent: true } }),
    /scenario SC-BAD-LIST: given\.modules must be a list/,
  );
});

test("malformed config shapes, prototype pollution keys, cycles and deep nesting are rejected", () => {
  const protoKeyCfg = {};
  Object.defineProperty(protoKeyCfg, "__proto__", { value: { hacked: true }, enumerable: true });
  const nestedProto = { inner: protoKeyCfg };
  const circular = {};
  circular.self = circular;
  let deep = {};
  for (let i = 0; i < 40; i += 1) deep = { next: deep };

  const cases = [
    { value: [1, 2], pattern: /not a list/ },
    { value: () => 1, pattern: /plain object/ },
    { value: Number.NaN, pattern: /finite number/ },
    { value: Number.POSITIVE_INFINITY, pattern: /finite number/ },
    { value: new Date(), pattern: /plain prototype/ },
    { value: Object.create({ polluted: true }), pattern: /plain prototype/ },
    { value: protoKeyCfg, pattern: /"__proto__" is forbidden/ },
    { value: nestedProto, pattern: /"__proto__" is forbidden/ },
    { value: circular, pattern: /circular/ },
    { value: deep, pattern: /nesting is too deep/ },
  ];
  for (const item of cases) {
    assert.throws(
      () => parseModuleEntries({ value: [{ module: "m", config: item.value }], id: "SC-CFG-NEG" }),
      item.pattern,
    );
  }
  assert.equal({}.hacked, undefined);
  assert.equal(Object.prototype.hacked, undefined);
});

test("YAML __proto__ keys are rejected at parse time and unknown modules never invoke factories", async () => {
  assert.throws(
    () =>
      parseScenarioYaml(
        "id: SC-YAML-PROTO\ngiven:\n  modules:\n    - module: m\n      config:\n        __proto__:\n          x: 1\nexpect:\n  silent: true\n",
      ),
    /forbidden mapping key "__proto__"/,
  );

  let called = false;
  await assert.rejects(
    () =>
      runScenario(
        { id: "SC-UNK", given: { modules: [{ module: "nope", config: { a: 1 } }] }, expect: { silent: true } },
        { modules: { nopeNotHere: () => ({ name: "x", apply() {} }) } },
      ),
    /scenario SC-UNK: unknown module "nope"/,
  ).then(() => {
    assert.equal(called, false);
  });

  const sandbox = await runScenario({
    id: "SC-SANDBOX-CFG",
    given: { modules: [{ module: "adapter-sandbox", config: { ignored: true } }] },
    expect: { silent: true },
  });
  assert.equal(sandbox.ok, true);
});

test("factory failure with config still disposes earlier modules and leaves no listeners", async () => {
  let disposed = 0;
  let probeHits = 0;
  await assert.rejects(
    () =>
      runScenario(
        {
          id: "SC-CFG-FAIL",
          given: { modules: ["good", { module: "bad", config: { payload: 1 } }] },
          expect: { silent: true },
        },
        {
          modules: {
            good: () => ({
              name: "good",
              apply(ctx) {
                ctx.provide("svc.test@1", { ok: true });
                ctx.on("probe", () => {
                  probeHits += 1;
                });
                ctx.effect(() => () => {
                  disposed += 1;
                });
              },
            }),
            bad: ({ config }) => {
              assert.deepEqual(config, { payload: 1 });
              throw new Error("cfg-boom");
            },
          },
        },
      ),
    /scenario SC-CFG-FAIL: module factory failed: cfg-boom/,
  );
  assert.equal(disposed, 1);
  assert.equal(probeHits, 0);
});

test("when content non-string is rejected while empty, control-char and long strings run cleanly", async () => {
  await assert.rejects(
    () =>
      runScenario({
        id: "SC-CONTENT-TYPE",
        when: [{ event: "message", type: "c2c", id: "m1", sender: "u1", content: 123 }],
        expect: { silent: true },
      }),
    /when entry "content" must be a string/,
  );

  const received = [];
  const modules = {
    sink: () => ({
      name: "sink",
      apply(ctx) {
        ctx.on("message.received", (msg) => received.push(msg));
      },
    }),
  };
  const result = await runScenario(
    {
      id: "SC-HOSTILE-CONTENT",
      given: { modules: ["sink"] },
      when: [
        { event: "message", type: "c2c", id: "m1", sender: "u1", content: "" },
        { event: "message", type: "c2c", id: "m2", sender: "u1", content: "a\u0000b\u001bc\n" },
        { event: "message", type: "c2c", id: "m3", sender: "u1", content: "x".repeat(20_000) },
      ],
      expect: { silent: true },
    },
    { modules },
  );
  assert.equal(result.ok, true);
  assert.equal(received.length, 3);
  assert.equal(received[2].segments[0].text.length, 20_000);
});

test("empty or missing expect is still rejected before module config factories run", async () => {
  let called = false;
  const modules = {
    mod: () => {
      called = true;
      return { name: "mod", apply() {} };
    },
  };
  for (const expectValue of [undefined, {}, { silent: false }, { replies: [] }]) {
    await assert.rejects(
      () =>
        runScenario(
          { id: "SC-EXPECT-CFG", given: { modules: [{ module: "mod", config: { a: 1 } }] }, when: [], expect: expectValue },
          { modules },
        ),
      /scenario SC-EXPECT-CFG: expect must contain at least one assertion/,
    );
  }
  assert.equal(called, false);
});
