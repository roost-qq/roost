// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { RuntimeError, loadRuntimeConfig } from "../src/index.ts";

const AI_ENV = {
  ROOST_AI_BASE_URL: "https://api.example.test/v1/",
  ROOST_AI_API_KEY: "sk-fake-ai-secret-111111",
  ROOST_AI_MODEL: "test-model",
};

test("loadRuntimeConfig resolves local defaults and redacts summary baseUrl and secrets", () => {
  const config = loadRuntimeConfig({
    env: { ...AI_ENV, ROOST_AI_BASE_URL: "https://user:pass123@api.example.test/v1/" },
    mode: "local",
  });
  assert.equal(config.mode, "local");
  assert.equal(config.ai.baseUrl, "https://user:pass123@api.example.test/v1");
  assert.deepEqual(config.adapters, ["local"]);
  assert.equal(config.qq, undefined);
  assert.equal(config.chatBotId, "local-bot");
  assert.equal(config.groupDefaultEnabled, true);
  assert.equal(config.readyTimeoutMs, 15000);
  assert.deepEqual(config.owners, []);
  assert.deepEqual(config.admins, []);

  const summary = config.summary;
  assert.equal(summary.baseUrl, "https://api.example.test");
  assert.equal(summary.model, "test-model");
  assert.equal(summary.owners, 0);
  assert.equal(summary.admins, 0);
  assert.deepEqual(summary.adapters, ["local"]);
  assert.ok(summary.modules.includes("adapter-local"));
  const serialized = JSON.stringify(summary);
  for (const forbidden of ["sk-fake-ai-secret-111111", "pass123", "apiKey", "clientSecret", "Authorization"]) {
    assert.ok(!serialized.includes(forbidden), `summary leaked ${forbidden}`);
  }
});

test("loadRuntimeConfig resolves qq mode, owners/admins, numbers and booleans", () => {
  const env = {
    ...AI_ENV,
    ROOST_QQ_APP_ID: "qq-app-1",
    ROOST_QQ_CLIENT_SECRET: "qq-secret-xyz",
    ROOST_OWNERS: "local:local-user, plain-user,local:local-user",
    ROOST_ADMINS: "qq-official:admin-1",
    ROOST_GROUP_DEFAULT_ENABLED: "false",
    ROOST_DATA_DIR: "/tmp/roost-data-x",
    ROOST_CHAT_BOT_ID: "custom-local-bot",
    ROOST_SYSTEM_PROMPT: "",
    ROOST_AI_TIMEOUT_MS: "2500",
    ROOST_AI_MAX_RETRIES: "0",
    ROOST_READY_TIMEOUT_MS: "800",
  };
  const config = loadRuntimeConfig({ env, mode: "qq" });
  assert.deepEqual(config.adapters, ["qq"]);
  assert.deepEqual(config.qq, { appId: "qq-app-1", clientSecret: "qq-secret-xyz" });
  assert.deepEqual(config.owners, ["local:local-user", "plain-user"]);
  assert.deepEqual(config.admins, ["qq-official:admin-1"]);
  assert.equal(config.groupDefaultEnabled, false);
  assert.equal(config.dataDir, "/tmp/roost-data-x");
  assert.equal(config.chatBotId, "custom-local-bot");
  assert.equal(config.systemPrompt, "");
  assert.equal(config.ai.timeoutMs, 2500);
  assert.equal(config.ai.maxRetries, 0);
  assert.equal(config.readyTimeoutMs, 800);
  assert.equal(config.summary.owners, 2);
  assert.equal(config.summary.admins, 1);
  assert.ok(!JSON.stringify(config.summary).includes("qq-secret-xyz"));
  assert.ok(!JSON.stringify(config.summary).includes("sk-fake-ai-secret-111111"));
  assert.deepEqual(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_GROUP_DEFAULT_ENABLED: "1" }, mode: "local" }).groupDefaultEnabled, true);
  assert.deepEqual(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_GROUP_DEFAULT_ENABLED: "0" }, mode: "local" }).groupDefaultEnabled, false);
});

test("loadRuntimeConfig rejects missing or blank AI and QQ configuration without echoing values", () => {
  const expectMissing = (env, mode, pattern) => {
    assert.throws(() => loadRuntimeConfig({ env, mode }), (error) => {
      assert.ok(error instanceof RuntimeError);
      assert.equal(error.code, "ROOST-E-RUNTIME-001");
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes("sk-fake-ai-secret-111111"));
      return true;
    });
  };
  expectMissing({}, "local", /ROOST_AI_BASE_URL/);
  expectMissing({ ...AI_ENV, ROOST_AI_BASE_URL: "  " }, "local", /ROOST_AI_BASE_URL/);
  expectMissing({ ...AI_ENV, ROOST_AI_API_KEY: "" }, "local", /ROOST_AI_API_KEY/);
  expectMissing({ ...AI_ENV, ROOST_AI_MODEL: " " }, "local", /ROOST_AI_MODEL/);
  expectMissing({ ...AI_ENV, ROOST_QQ_APP_ID: "app-only" }, "qq", /ROOST_QQ_CLIENT_SECRET/);
  expectMissing({ ...AI_ENV, ROOST_QQ_CLIENT_SECRET: "s" }, "qq", /ROOST_QQ_APP_ID/);
  expectMissing({ ...AI_ENV }, "qq", /ROOST_QQ_APP_ID/);
});

test("loadRuntimeConfig rejects unknown ROOST_* variables and invalid modes or adapters", () => {
  for (const key of ["ROOST_GROUP_SWITCH_LEGACY", "ROOST_UNKNOWN_THING", "ROOST_LANG"]) {
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, [key]: "x" }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes(key) && !error.message.includes('"x"'),
    );
  }
  assert.equal(loadRuntimeConfig({ env: { ...AI_ENV, PATH: "ignored", HOME: "ignored" }, mode: "local" }).mode, "local");
  for (const mode of ["QQ", "web", "", undefined]) {
    assert.throws(() => loadRuntimeConfig({ env: { ...AI_ENV }, mode }), /mode must be/);
  }
  for (const adapters of [[], ["web"], ["local", "local"], "local", [123]]) {
    assert.throws(() => loadRuntimeConfig({ env: { ...AI_ENV }, mode: "local", overrides: { adapters } }), /adapters/);
  }
});

test("loadRuntimeConfig rejects malformed URLs and numeric or boolean fields with code 002", () => {
  const badUrls = ["not a url", "ftp://example.com/v1", "http://", "https://example.com/v1?x=1", "https://example.com/v1#frag", "https://example.com/v1#"];
  for (const baseUrl of badUrls) {
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_AI_BASE_URL: baseUrl }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_AI_BASE_URL"),
    );
  }
  const badEnvs = [
    { ROOST_AI_TIMEOUT_MS: "0" },
    { ROOST_AI_TIMEOUT_MS: "-3" },
    { ROOST_AI_TIMEOUT_MS: "1.5" },
    { ROOST_AI_TIMEOUT_MS: "abc" },
    { ROOST_AI_MAX_RETRIES: "-1" },
    { ROOST_GROUP_DEFAULT_ENABLED: "maybe" },
    { ROOST_CHAT_BOT_ID: "a b" },
    { ROOST_DATA_DIR: "   " },
    { ROOST_SYSTEM_PROMPT: 123 },
    { ROOST_READY_TIMEOUT_MS: "0" },
  ];
  for (const extra of badEnvs) {
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, ...extra }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002",
      JSON.stringify(extra),
    );
  }
});

test("loadRuntimeConfig rejects malformed ROOST_OWNERS and ROOST_ADMINS entries", () => {
  const badLists = ["local:", ":user", "a,,b", ",a", "a,", "a b", "local: user", ["ok", 42], ["local:"], 123];
  for (const value of badLists) {
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_OWNERS: value }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_OWNERS"),
    );
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_ADMINS: value }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_ADMINS"),
    );
  }
  const empty = loadRuntimeConfig({ env: { ...AI_ENV, ROOST_OWNERS: "  " }, mode: "local" });
  assert.deepEqual(empty.owners, []);
});

test("loadRuntimeConfig applies overrides over env and supports multi-adapter plans", () => {
  const env = { ...AI_ENV, ROOST_QQ_APP_ID: "qq-app", ROOST_QQ_CLIENT_SECRET: "qq-sec" };
  const config = loadRuntimeConfig({
    env,
    mode: "local",
    overrides: { model: "override-model", baseUrl: "http://127.0.0.1:9000/v1", adapters: ["local", "qq"] },
  });
  assert.equal(config.ai.model, "override-model");
  assert.equal(config.ai.baseUrl, "http://127.0.0.1:9000/v1");
  assert.equal(config.summary.baseUrl, "http://127.0.0.1:9000");
  assert.deepEqual(config.adapters, ["local", "qq"]);
  assert.ok(config.qq);
  assert.ok(config.summary.modules.includes("adapter-local"));
  assert.ok(config.summary.modules.includes("adapter-qq-official"));
});

test("loadRuntimeConfig validates input object shapes", () => {
  assert.throws(() => loadRuntimeConfig(null), /input must be an object/);
  assert.throws(() => loadRuntimeConfig({ env: [], mode: "local" }), /env must be an object/);
  assert.throws(() => loadRuntimeConfig({ env: AI_ENV, mode: "local", overrides: "x" }), /overrides must be an object/);
});

test("face image configuration defaults to auto with the 20px inline size and appears in the summary", () => {
  const config = loadRuntimeConfig({ env: { ...AI_ENV }, mode: "local" });
  assert.deepEqual(config.faceImages, { mode: "auto", size: 20 });
  assert.equal(config.summary.qqFaceImages, "auto");
  assert.equal(config.summary.qqFaceImageSize, 20);
  assert.equal("qqFaceImageDir" in config.summary, false);
});

test("face image env variables are allowlisted, trimmed and exposed in the redacted summary", () => {
  const config = loadRuntimeConfig({
    env: {
      ...AI_ENV,
      ROOST_QQ_APP_ID: "app",
      ROOST_QQ_CLIENT_SECRET: "secret-value-123",
      ROOST_QQ_FACE_IMAGES: " off ",
      ROOST_QQ_FACE_IMAGE_SIZE: " 12 ",
    },
    mode: "qq",
  });
  assert.deepEqual(config.faceImages, { mode: "off", size: 12 });
  assert.equal(config.summary.qqFaceImages, "off");
  assert.equal(config.summary.qqFaceImageSize, 12);
  assert.equal(JSON.stringify(config.summary).includes("secret-value-123"), false);
  const auto = loadRuntimeConfig({
    env: { ...AI_ENV, ROOST_QQ_FACE_IMAGES: "AUTO", ROOST_QQ_FACE_IMAGE_SIZE: "32" },
    mode: "local",
  });
  assert.equal(auto.faceImages.mode, "auto");
  assert.equal(auto.faceImages.size, 32);
});

test("invalid face image configuration is rejected with code 002 without echoing values", () => {
  for (const value of ["on", "true", "", "OFF!", "maybe", 123]) {
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGES: value }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_QQ_FACE_IMAGES") && (String(value).length === 0 || !error.message.includes(String(value))),
    );
  }
  for (const value of ["7", "33", "002", "14.5", "1e1", "20px", "", "abc", 3.5]) {
    assert.throws(
      () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGE_SIZE: value }, mode: "local" }),
      (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_QQ_FACE_IMAGE_SIZE") && (String(value).length === 0 || !error.message.includes(String(value))),
    );
  }
});

test("face image overrides take precedence over env values", () => {
  const config = loadRuntimeConfig({
    env: { ...AI_ENV, ROOST_QQ_FACE_IMAGES: "auto", ROOST_QQ_FACE_IMAGE_SIZE: "8" },
    mode: "local",
    overrides: { faceImages: "off", faceImageSize: 24 },
  });
  assert.deepEqual(config.faceImages, { mode: "off", size: 24 });
  assert.equal(config.summary.qqFaceImages, "off");
  assert.equal(config.summary.qqFaceImageSize, 24);
});

test("the removed local face image directory variable is no longer accepted", () => {
  assert.throws(
    () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGE_DIR: "/opt/faces" }, mode: "local" }),
    (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("unknown configuration variable"),
  );
});

test("face image size accepts the boundary integers 8 and 32 via env strings", () => {
  assert.deepEqual(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGE_SIZE: "8" }, mode: "local" }).faceImages, { mode: "auto", size: 8 });
  assert.deepEqual(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGE_SIZE: "32" }, mode: "local" }).faceImages, { mode: "auto", size: 32 });
});

test("ROOST_QQ_FACE_IMAGE_DIR is rejected as an unknown configuration variable", () => {
  assert.throws(
    () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGE_DIR: "/tmp" }, mode: "local" }),
    (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("unknown configuration variable: ROOST_QQ_FACE_IMAGE_DIR"),
  );
});

test("the redacted summary exposes the face image size but never a local directory", () => {
  const config = loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGE_SIZE: "16" }, mode: "local" });
  const json = JSON.stringify(config.summary);
  assert.ok(json.includes('"qqFaceImageSize":16'));
  assert.equal(json.includes("qqFaceImageDir"), false);
  assert.equal(json.includes("/opt"), false);
});

test("mode and size configuration are validated independently", () => {
  assert.deepEqual(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGES: "off" }, mode: "local" }).faceImages, { mode: "off", size: 20 });
  assert.throws(
    () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_QQ_FACE_IMAGES: "off", ROOST_QQ_FACE_IMAGE_SIZE: "002" }, mode: "local" }),
    (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_QQ_FACE_IMAGE_SIZE"),
  );
});

test("a size-only override keeps the auto mode", () => {
  const config = loadRuntimeConfig({ env: { ...AI_ENV }, mode: "local", overrides: { faceImageSize: 28 } });
  assert.deepEqual(config.faceImages, { mode: "auto", size: 28 });
});

test("ROOST_AI_VISION defaults to auto and parses auto/off (task 044)", () => {
  assert.equal(loadRuntimeConfig({ env: { ...AI_ENV }, mode: "local" }).ai.vision, "auto");
  assert.equal(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_AI_VISION: "off" }, mode: "local" }).ai.vision, "off");
  assert.equal(loadRuntimeConfig({ env: { ...AI_ENV, ROOST_AI_VISION: " AUTO " }, mode: "local" }).ai.vision, "auto");
  assert.equal(loadRuntimeConfig({ env: { ...AI_ENV }, mode: "local", overrides: { vision: "off" } }).ai.vision, "off");
  assert.throws(
    () => loadRuntimeConfig({ env: { ...AI_ENV, ROOST_AI_VISION: "on" }, mode: "local" }),
    (error) => error.code === "ROOST-E-RUNTIME-002" && error.message.includes("ROOST_AI_VISION"),
  );
});

test("the redacted summary exposes aiVision but never the api key", () => {
  const summary = loadRuntimeConfig({ env: { ...AI_ENV, ROOST_AI_VISION: "off" }, mode: "local" }).summary;
  assert.equal(summary.aiVision, "off");
  const json = JSON.stringify(summary);
  assert.equal(json.includes("sk-fake-ai-secret-111111"), false);
});
