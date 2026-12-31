// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { ERROR_SUMMARY_LIMIT, summarizeError } from "../src/index.ts";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("summarizeError bounds 1000-char server echoes, redacts secrets and drops lone surrogates", () => {
  const echo = "E".repeat(1000);
  const error = new Error(`upstream 400: api_key=sk-supersecret123456 Bearer tok-abc ${echo} \uD800 \uDE00`);
  error.code = "BAD_REQUEST";
  error.status = 400;
  const summary = summarizeError(error, ["custom-secret"]);
  assert.equal([...summary].length <= ERROR_SUMMARY_LIMIT, true);
  assert.equal(summary.length <= 200, true);
  assert.equal(summary.includes(echo), false);
  assert.equal(summary.includes("sk-supersecret123456"), false);
  assert.equal(summary.includes("tok-abc"), false);
  assert.equal(LONE_SURROGATE.test(summary), false);
  assert.ok(summary.includes("Error"));
  assert.ok(summary.includes("code=BAD_REQUEST"));
  assert.ok(summary.includes("status=400"));
  assert.ok(summary.includes("api_key=***"));
  assert.ok(summary.includes("Bearer ***"));
});

test("summarizeError traverses cause chains, collapses whitespace and handles non-errors", () => {
  const root = new Error("root\nerror   with\nspaces");
  const middle = new Error("middle", { cause: root });
  const top = new Error("top", { cause: middle });
  const summary = summarizeError(top, []);
  assert.ok(summary.includes("top"));
  assert.ok(summary.includes("root error with spaces"));
  assert.ok(summary.includes("<- cause:"));
  assert.equal(summary.includes("\n"), false);
  assert.equal(summarizeError("raw failure", []), "raw failure");
  assert.equal(summarizeError(null, []), "UnknownError");
  assert.equal(summarizeError(undefined, []), "UnknownError");
  const cyclic = new Error("loop");
  cyclic.cause = cyclic;
  const cyclicSummary = summarizeError(cyclic, []);
  assert.ok(cyclicSummary.length > 0);
  assert.equal([...cyclicSummary].length <= ERROR_SUMMARY_LIMIT, true);
});
