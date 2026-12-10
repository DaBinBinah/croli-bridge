import test from "node:test";
import assert from "node:assert/strict";

import {
  authSuccess,
  isLoopbackURL,
  normalizeBaseURL,
  parseConnection,
} from "../src/connection.mjs";

const BASE = "http://127.0.0.1:18616/r/abc123/v1";
const KEY = "test-key-123456";

test("normalizes a loopback OpenAI-compatible base URL", () => {
  assert.equal(
    normalizeBaseURL(`${BASE}/chat/completions`),
    BASE,
  );
  assert.equal(isLoopbackURL(BASE), true);
});

test("rejects non-loopback URLs", () => {
  assert.throws(
    () => normalizeBaseURL("https://example.com/v1"),
    /只允许连接/,
  );
});

test("parses pipe, two-line, JSON and labelled connection formats", () => {
  const expected = { baseURL: BASE, apiKey: KEY, source: "manual" };
  assert.deepEqual(parseConnection(`${BASE} | ${KEY}`), expected);
  assert.deepEqual(parseConnection(`${BASE}\n${KEY}`), expected);
  assert.deepEqual(
    parseConnection(JSON.stringify({ baseURL: BASE, apiKey: KEY })),
    expected,
  );
  assert.deepEqual(
    parseConnection(`base_url=${BASE}\napi_key=${KEY}`),
    expected,
  );
});

test("requires both an address and a key", () => {
  assert.throws(() => parseConnection(""), /请粘贴/);
  assert.throws(() => parseConnection(BASE), /格式/);
});

test("keeps account identity and Croli metadata on auth success", () => {
  const result = authSuccess(
    { baseURL: BASE, apiKey: KEY, source: "process:OPENAI_BASE_URL" },
    {},
    {
      uid: "user_connection_test",
      accountId: "connection@example.test",
      refreshToken: "refresh-connection",
      expiresAt: Date.now() + 60_000,
      metadata: {
        croliUserId: "user_connection_test",
        croliAccessToken: "synthetic-account-token",
      },
    },
  );

  assert.equal(result.type, "success");
  assert.equal(result.uid, "user_connection_test");
  assert.equal(result.accountId, "connection@example.test");
  assert.equal(result.refresh, "refresh-connection");
  assert.equal(result.metadata.croliUserId, "user_connection_test");
  assert.equal(result.metadata.baseURL, BASE);
});

test("falls back to a unique local identity when no account JWT exists", () => {
  const first = authSuccess({ baseURL: BASE, apiKey: KEY, source: "manual" });
  const second = authSuccess({
    baseURL: BASE,
    apiKey: `${KEY}-other`,
    source: "manual",
  });

  assert.match(first.uid, /^local-[a-f0-9]{16}$/);
  assert.notEqual(first.uid, second.uid);
  assert.equal(first.accountId, undefined);
});
