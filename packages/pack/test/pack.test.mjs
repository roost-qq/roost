// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkPackModules, validatePack } from "../src/index.ts";
import {
  SEMVER_PATTERN,
  compareSemver,
  parseSemverStrict,
  resolveVersionStrict,
  satisfiesRange,
} from "../src/semver.ts";

function validPack(overrides = {}) {
  return {
    id: "pack-echo",
    version: "0.1.0",
    title: "Echo pack",
    description: "Minimal echo feature pack",
    modules: [{ name: "adapter-qq-official", range: "^0.1.0" }],
    defaults: { appId: "test-app" },
    scenarios: ["SC-ADAPTER-QQ-001"],
    license: "MPL-2.0",
    maintainer: "Roost maintainers",
    sourceUrl: "https://github.com/roost-qq/roost",
    ...overrides,
  };
}

test("validatePack accepts a complete pack manifest", () => {
  const result = validatePack(validPack());
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("validatePack rejects missing required fields", () => {
  const pack = validPack();
  delete pack.title;
  delete pack.license;
  const result = validatePack(pack);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("pack.title")));
  assert.ok(result.errors.some((error) => error.includes("pack.license")));
});

test("validatePack rejects invalid pack ids", () => {
  for (const id of ["Pack_Echo", "-echo", "Echo Pack", ""]) {
    const result = validatePack(validPack({ id }));
    assert.equal(result.ok, false, `expected id ${JSON.stringify(id)} to be rejected`);
  }
  const pattern = validatePack(validPack({ id: "Bad_Id" }));
  assert.ok(pattern.errors.some((error) => error.includes("pack.id")));
});

test("validatePack rejects invalid semver versions", () => {
  for (const version of ["1.2", "v1.2.3", "abc", ""]) {
    const result = validatePack(validPack({ version }));
    assert.equal(result.ok, false, `expected version ${JSON.stringify(version)} to be rejected`);
  }
  const bad = validatePack(validPack({ version: "1.2" }));
  assert.ok(bad.errors.some((error) => error.includes("pack.version")));
});

test("validatePack rejects unknown top-level fields such as embedded code", () => {
  for (const field of ["entry", "code", "scripts"]) {
    const result = validatePack(validPack({ [field]: "index.js" }));
    assert.equal(result.ok, false, `expected field ${field} to be rejected`);
    assert.ok(result.errors.some((error) => error.includes(`pack.${field}`)));
  }
});

test("validatePack rejects an empty modules list", () => {
  const result = validatePack(validPack({ modules: [] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("pack.modules")));
});

test("validatePack rejects unknown module properties and malformed entries", () => {
  const result = validatePack(validPack({ modules: [{ name: "adapter-qq-official", range: "^0.1.0", code: "x" }] }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("pack.modules[0].code")));
  const nonObject = validatePack(validPack({ modules: ["adapter-qq-official"] }));
  assert.equal(nonObject.ok, false);
});

test("checkPackModules succeeds when a matching module version is available", () => {
  const pack = validPack();
  const result = checkPackModules(pack, [{ name: "adapter-qq-official", version: "0.1.0" }]);
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("checkPackModules reports missing modules", () => {
  const pack = validPack();
  const result = checkPackModules(pack, [{ name: "kernel", version: "0.1.0" }]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('module "adapter-qq-official" is not available')));
});

test("checkPackModules reports unsatisfied version ranges", () => {
  const pack = validPack();
  const result = checkPackModules(pack, [{ name: "adapter-qq-official", version: "0.2.0" }]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("do not satisfy range")));
});

test("validatePack rejects non-object roots and malformed sourceUrl", () => {
  assert.deepEqual(validatePack(null), { ok: false, errors: ["pack manifest must be a JSON object"] });
  const badUrl = validatePack(validPack({ sourceUrl: "not a uri" }));
  assert.equal(badUrl.ok, false);
  assert.ok(badUrl.errors.some((error) => error.includes("pack.sourceUrl must be a valid URI")));
});

test("validatePack rejects missing or non-array modules", () => {
  const missing = validPack();
  delete missing.modules;
  assert.ok(validatePack(missing).errors.some((error) => error === "pack.modules is required"));
  assert.ok(
    validatePack(validPack({ modules: "echo" })).errors.some((error) => error === "pack.modules must be an array"),
  );
});

test("validatePack rejects malformed optional fields", () => {
  const result = validatePack(
    validPack({
      description: 42,
      defaults: [],
      scenarios: "not-array",
      provides: [123],
    }),
  );
  assert.equal(result.ok, false);
  for (const expected of [
    "pack.description must be a string",
    "pack.defaults must be an object",
    "pack.scenarios must be an array of strings",
    "pack.provides must be an array of strings",
  ]) {
    assert.ok(result.errors.includes(expected), `expected ${expected} in ${result.errors.join("; ")}`);
  }
});

test("checkPackModules reports invalid range strings", () => {
  const result = checkPackModules(validPack({ modules: [{ name: "adapter-qq-official", range: "^bad" }] }), [
    { name: "adapter-qq-official", version: "0.1.0" },
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('has an invalid range "^bad"')));
});

test("validatePack accepts strict SemVer prerelease and build metadata forms", () => {
  for (const version of ["1.0.0", "1.0.0-alpha+build", "1.0.0-rc.1+build.2", "1.0.0+001", "0.0.0-0"]) {
    const result = validatePack(validPack({ version }));
    assert.deepEqual(result, { ok: true, errors: [] }, `expected ${JSON.stringify(version)} to be accepted`);
  }
});

test("validatePack rejects malformed SemVer strings strictly", () => {
  const invalid = [
    "1.0.0-",
    "1.0.0-rc..1",
    "1.0.0-01",
    "1.0.0+",
    "1.0.0+build..1",
    "1.0.0-alpha_1",
    "01.2.3",
    "1.02.3",
    "1.0.0 ",
    " 1.0.0",
    "1.0.0-α",
    "1.0.0+build+more",
  ];
  for (const version of invalid) {
    const result = validatePack(validPack({ version }));
    assert.equal(result.ok, false, `expected ${JSON.stringify(version)} to be rejected`);
    assert.ok(result.errors.some((error) => error.includes("pack.version")));
  }
});

test("pack schema version pattern matches runtime SemVer acceptance", () => {
  const schema = JSON.parse(readFileSync(new URL("../../sdk/schemas/pack.schema.json", import.meta.url), "utf8"));
  const pattern = schema.properties.version.pattern;
  assert.equal(pattern, SEMVER_PATTERN);
  const regex = new RegExp(pattern);
  const corpus = [
    "1.0.0",
    "1.0.0-alpha+build",
    "1.0.0-rc.1+build.2",
    "1.0.0-x.7.z.92",
    "1.0.0+001",
    "1.0.0-",
    "1.0.0-rc..1",
    "1.0.0-01",
    "1.0.0+",
    "1.0.0-alpha_1",
    "01.2.3",
    "1.2",
    "v1.2.3",
    "1.0.0-α",
  ];
  for (const version of corpus) {
    const runtimeOk = validatePack(validPack({ version })).ok;
    assert.equal(regex.test(version), runtimeOk, `schema/runtime mismatch for ${JSON.stringify(version)}`);
  }
});

test("exact version constraints reject prerelease-only versions", () => {
  const pack = validPack({ modules: [{ name: "adapter-qq-official", range: "1.0.0" }] });
  const prereleaseOnly = checkPackModules(pack, [{ name: "adapter-qq-official", version: "1.0.0-rc.1" }]);
  assert.equal(prereleaseOnly.ok, false);
  assert.ok(prereleaseOnly.errors.some((error) => error.includes("do not satisfy range")));
  const exact = checkPackModules(pack, [{ name: "adapter-qq-official", version: "1.0.0" }]);
  assert.deepEqual(exact, { ok: true, errors: [] });
  const withBuild = checkPackModules(pack, [{ name: "adapter-qq-official", version: "1.0.0+build.5" }]);
  assert.deepEqual(withBuild, { ok: true, errors: [] });
});

test("range matching keeps prerelease precedence and npm-style prerelease opt-in", () => {
  assert.equal(satisfiesRange("1.0.0-rc.1", "^1.0.0"), false);
  assert.equal(satisfiesRange("1.1.0-rc.1", "^1.0.0"), false);
  assert.equal(satisfiesRange("1.0.0-rc.2", "^1.0.0-rc.1"), true);
  assert.equal(satisfiesRange("1.0.0-rc.1", "~1.0.0"), false);
  assert.equal(satisfiesRange("1.2.0-beta.1", "~1.2.0"), false);
  assert.equal(satisfiesRange("1.2.0-beta.2", "~1.2.0-beta.1"), true);
  assert.equal(satisfiesRange("1.0.0-rc.1", ">=1.0.0"), false);
  assert.equal(satisfiesRange("1.0.0-rc.2", ">=1.0.0-rc.1"), true);
  assert.equal(satisfiesRange("1.0.0-rc.1", "1.0.0-rc.1"), true);
  assert.equal(satisfiesRange("1.0.0-rc.1", "*"), true);
});

test("SemVer precedence follows 2.0.0 ordering and ignores build metadata", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  for (let index = 0; index < ordered.length - 1; index += 1) {
    const left = parseSemverStrict(ordered[index]);
    const right = parseSemverStrict(ordered[index + 1]);
    assert.ok(compareSemver(left, right) < 0, `${ordered[index]} should precede ${ordered[index + 1]}`);
    assert.ok(compareSemver(right, left) > 0);
  }
  assert.equal(compareSemver(parseSemverStrict("1.0.0+a"), parseSemverStrict("1.0.0+b")), 0);
  assert.ok(compareSemver(parseSemverStrict("1.0.0-alpha.2"), parseSemverStrict("1.0.0-alpha.beta")) < 0);
});

test("resolveVersionStrict picks the highest stable match and skips invalid available versions", () => {
  const versions = ["1.0.0", "1.0.1", "1.1.0-rc.1", "not-a-version"];
  assert.equal(resolveVersionStrict(["^1.0.0"], versions), "1.0.1");
  assert.equal(resolveVersionStrict(["1.0.0"], ["1.0.0-rc.1"]), null);
  assert.equal(resolveVersionStrict(["^1.0.0-rc.1"], ["1.0.0-rc.1", "1.0.0-rc.2", "1.0.0"]), "1.0.0");
  assert.throws(() => resolveVersionStrict(["^bad"], ["1.0.0"]), /invalid semver/);
});
