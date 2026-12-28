import test from "node:test";
import assert from "node:assert/strict";

import { isAccountBanned } from "../src/ban.mjs";

test("recognizes an account ban in the shapes Croli may send it", () => {
  for (const body of [
    '{"error":{"message":"User has been banned (request id: x)"}}',
    "new_api_error: User has been banned",
    "Your account has been permanently banned.",
    "This account is banned for violating the terms",
    "User has been banned from Croli",
    '{"code":"user_banned"}',
    "该账号已被封禁",
    '{"message":"\\u8be5\\u8d26\\u53f7\\u5df2\\u88ab\\u5c01\\u7981"}',
  ]) {
    assert.equal(isAccountBanned(403, body), true, body);
    assert.equal(isAccountBanned("401", body), true, body);
  }
});

test("other refusals are not an account ban", () => {
  for (const body of [
    "User is banned from using this model",
    "Your account is banned from the free tier",
    "User is banned from using claude-opus-5.5",
    "The owner of this website has banned your IP address",
    "Your account is not banned",
    "该账号已被封禁使用此模型",
    "账号未被封禁",
    '{"error":"model not allowed"}',
    "请将croli升级到最新版本后使用（0.0.18及以上）",
    "",
    null,
  ]) {
    assert.equal(isAccountBanned(403, body), false, String(body));
  }
  assert.equal(isAccountBanned(500, "User has been banned"), false);
});
