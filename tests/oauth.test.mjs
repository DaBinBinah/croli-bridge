import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CroliBridgePlugin as CroliLocalPlugin } from "../index.mjs";
import { accountAuthSuccess } from "../src/connection.mjs";
import { CroliOAuthError, startCroliOAuth } from "../src/oauth.mjs";

const UID = "user_oauth_test";
const EMAIL = "oauth@example.test";
const BASE = "http://127.0.0.1:18616/r/oauthroute/v1";
const KEY = "oauth-route-key-123456";

function makeJwt(payload) {
  const header = Buffer.from(
    JSON.stringify({ alg: "none", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.synthetic-signature`;
}

function accountToken(sub = UID) {
  return makeJwt({
    sub,
    exp: Math.floor(Date.now() / 1000) + 3600,
    client_id: "client_synthetic",
  });
}

function oauthFetch(token, log = []) {
  return async (url, init = {}) => {
    const address = String(url);
    if (address.endsWith("/oauth/token")) {
      assert.match(init.headers["user-agent"], /Croli\/0\.0\.22/);
      const body = new URLSearchParams(init.body);
      log.push({ address, body });
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("code"), "test-code");
      assert.ok(body.get("code_verifier"));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: token,
            refresh_token: "refresh-oauth-test",
            expires_in: 3600,
          };
        },
      };
    }
    if (address.endsWith("/oauth/userinfo")) {
      assert.equal(init.headers.authorization, `Bearer ${token}`);
      assert.match(init.headers["user-agent"], /Croli\/0\.0\.22/);
      return {
        ok: true,
        status: 200,
        async json() {
          return { sub: UID, email: EMAIL, name: "OAuth Test" };
        },
      };
    }
    assert.match(address, /\/credits\/v1\/account\/balance$/);
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    assert.match(init.headers["user-agent"], /Croli\/0\.0\.22/);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          balance: 4321,
          trial: {
            active: true,
            dailyLimitCredits: 2000,
            usedCredits: 100,
            remainingCredits: 1900,
            nextResetAt: "2026-12-02T00:00:00Z",
            endsAt: "2026-12-07T00:00:00Z",
          },
        };
      },
    };
  };
}

async function finishFlow(flow, query) {
  const response = await fetch(`${flow.redirectUri}?${query}`);
  assert.equal(response.status, 200);
  return response.text();
}

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "croli-bridge-oauth-"));
  const magpie = path.join(root, "magpie");
  const croli = path.join(root, "croli");
  fs.mkdirSync(magpie);
  fs.mkdirSync(croli);
  return { magpie, croli };
}

function writeDesktopLogin(dir, token) {
  fs.writeFileSync(
    path.join(dir, "auth.json"),
    JSON.stringify({
      access_token: token,
      refresh_token: "desktop-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
}

function desktopFetch(options = {}) {
  const oauthToken = accountToken();
  const desktopToken = accountToken(options.desktopUid ?? UID);
  return async (url, init = {}) => {
    const address = String(url);
    if (address.endsWith("/models")) {
      assert.equal(init.headers.authorization, `Bearer ${KEY}`);
      return {
        ok: true,
        status: 200,
        async json() {
          return { data: [{ id: "gpt-6.1-sol" }] };
        },
      };
    }
    if (address.endsWith("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: oauthToken,
            refresh_token: "refresh-oauth-test",
            expires_in: 3600,
          };
        },
      };
    }
    if (address.endsWith("/oauth/userinfo")) {
      const authorization = init.headers.authorization;
      const isDesktop = authorization === `Bearer ${desktopToken}`;
      return {
        ok: true,
        status: 200,
        async json() {
          return isDesktop
            ? {
                sub: options.desktopUid ?? UID,
                email: options.desktopEmail ?? EMAIL,
              }
            : { sub: UID, email: EMAIL, name: "OAuth Test" };
        },
      };
    }
    assert.match(address, /\/credits\/v1\/account\/balance$/);
    return {
      ok: true,
      status: 200,
      async json() {
        return { balance: 4321 };
      },
    };
  };
}

async function signInWithPlugin(plugin) {
  const authorization = await plugin.auth.methods[1].authorize();
  const url = new URL(authorization.url);
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");

  const response = await fetch(
    `${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`,
  );
  assert.equal(response.status, 200);
  return authorization.callback();
}

test("the web sign-in exchanges the code and reads the account credits", async () => {
  const token = accountToken();
  const log = [];
  const flow = await startCroliOAuth({
    fetchImpl: oauthFetch(token, log),
    timeoutMs: 5000,
  });

  assert.match(flow.url, /^https:\/\/clerk\.croli\.net\/oauth\/authorize\?/);
  const authorize = new URL(flow.url);
  assert.equal(authorize.searchParams.get("client_id"), "znV4SkcUsY1AektQ");
  assert.equal(authorize.searchParams.get("redirect_uri"), flow.redirectUri);
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(
    authorize.searchParams.get("scope"),
    "profile email offline_access",
  );
  assert.ok(authorize.searchParams.get("code_challenge"));

  const page = await finishFlow(
    flow,
    `code=test-code&state=${encodeURIComponent(flow.state)}`,
  );
  assert.match(page, /授权成功/);

  const result = await flow.complete();
  assert.equal(result.uid, UID);
  assert.equal(result.email, EMAIL);
  assert.equal(result.name, "OAuth Test");
  assert.equal(result.accessToken, token);
  assert.equal(result.refreshToken, "refresh-oauth-test");
  assert.ok(result.expiresAt > Date.now());
  assert.equal(result.credits.balance, 4321);
  assert.equal(result.credits.trial.used, 100);
  assert.equal(log.length, 1);
});

test("a callback with another state is rejected", async () => {
  const flow = await startCroliOAuth({
    fetchImpl: async () => {
      throw new Error("must not exchange a mismatched callback");
    },
    timeoutMs: 5000,
  });

  const page = await finishFlow(flow, "code=test-code&state=wrong-state");
  assert.match(page, /state 不匹配/);
  await assert.rejects(flow.complete(), /state/);
});

test("canceling the consent page is reported as canceled", async () => {
  const flow = await startCroliOAuth({
    fetchImpl: async () => {
      throw new Error("must not exchange a canceled sign-in");
    },
    timeoutMs: 5000,
  });

  const page = await finishFlow(
    flow,
    `error=access_denied&state=${encodeURIComponent(flow.state)}`,
  );
  assert.match(page, /取消了授权/);
  await assert.rejects(
    flow.complete(),
    (error) =>
      error instanceof CroliOAuthError && /取消了 Croli 授权/.test(error.message),
  );
});

test("aborting a waiting sign-in closes the local callback", async () => {
  const flow = await startCroliOAuth({
    fetchImpl: async () => {
      throw new Error("must not exchange an aborted sign-in");
    },
    timeoutMs: 5000,
  });
  const controller = new AbortController();
  const completion = flow.complete({ signal: controller.signal });
  controller.abort();

  await assert.rejects(completion, (error) => error.name === "AbortError");
});

test("an account without a local route keeps credits but borrows no key", () => {
  const start = Date.now();
  const result = accountAuthSuccess({
    uid: UID,
    accountId: EMAIL,
    refreshToken: "refresh-oauth-test",
    expiresAt: start + 3600_000,
    metadata: { croliUserId: UID, authSource: "oauth" },
  });

  assert.equal(result.type, "success");
  assert.equal(result.uid, UID);
  assert.equal(result.accountId, EMAIL);
  assert.equal(result.access, "");
  assert.equal(result.refresh, "refresh-oauth-test");
  assert.equal(result.metadata.baseURL, undefined);
  assert.equal(result.metadata.authSource, "oauth");
});

test("a new web sign-in clears a stale route from the existing account", () => {
  const result = accountAuthSuccess(
    {
      uid: UID,
      accountId: EMAIL,
      refreshToken: "refresh-oauth-test",
      expiresAt: Date.now() + 3600_000,
      metadata: { croliUserId: UID, authSource: "oauth" },
    },
    {
      existing: {
        access: "old-route-key-123456",
        metadata: {
          baseURL: "http://127.0.0.1:19999/r/stale/v1",
          source: "magpie-auth",
          croliUserId: UID,
        },
      },
    },
  );

  assert.equal(result.access, "");
  assert.equal(result.metadata.baseURL, undefined);
  assert.equal(result.metadata.source, undefined);
  assert.equal(result.metadata.croliUserId, UID);
});

test("an oauth account already logged in on this machine keeps its route", () => {
  const result = accountAuthSuccess(
    {
      uid: UID,
      accountId: EMAIL,
      refreshToken: "refresh-oauth-test",
      expiresAt: Date.now() + 3600_000,
      metadata: { croliUserId: UID, authSource: "oauth" },
    },
    {
      connection: {
        baseURL: "http://127.0.0.1:18616/r/route123/v1",
        apiKey: "route-key-123456",
        source: "process:OPENAI_BASE_URL",
      },
    },
  );

  assert.equal(result.access, "route-key-123456");
  assert.equal(
    result.metadata.baseURL,
    "http://127.0.0.1:18616/r/route123/v1",
  );
  assert.equal(result.metadata.source, "process:OPENAI_BASE_URL");
});

test("the oauth method binds the route when Croli is on the same account", async () => {
  const dirs = tempDirs();
  writeDesktopLogin(dirs.croli, accountToken());
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [{ baseURL: BASE, apiKey: KEY, source: "process:test" }],
    fetchImpl: desktopFetch(),
  });

  const result = await signInWithPlugin(plugin);

  assert.equal(result.type, "success");
  assert.equal(result.uid, UID);
  assert.equal(result.accountId, EMAIL);
  assert.equal(result.access, KEY);
  assert.equal(result.metadata.baseURL, BASE);
  assert.equal(result.metadata.authSource, "oauth");
  assert.equal(result.metadata.source, "process:test");
});

test("the oauth method keeps credits but drops the route on another account", async () => {
  const dirs = tempDirs();
  writeDesktopLogin(dirs.croli, accountToken("user_another_desktop_login"));
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [{ baseURL: BASE, apiKey: KEY, source: "process:test" }],
    fetchImpl: desktopFetch({
      desktopUid: "user_another_desktop_login",
      desktopEmail: "another@example.test",
    }),
  });

  const result = await signInWithPlugin(plugin);

  assert.equal(result.type, "success");
  assert.equal(result.uid, UID);
  assert.equal(result.accountId, EMAIL);
  assert.equal(result.access, "");
  assert.equal(result.metadata.baseURL, undefined);
});


test("the paste method accepts the callback address from another machine", async () => {
  const dirs = tempDirs();
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: desktopFetch(),
  });
  const method = plugin.auth.methods.find((item) => item.label.startsWith("粘贴回调地址"));
  const authorization = await method.authorize();
  assert.equal(authorization.method, "code");
  const url = new URL(authorization.url);
  const state = url.searchParams.get("state");
  const redirectUri = url.searchParams.get("redirect_uri");

  const result = await authorization.callback(
    `${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`,
  );

  assert.equal(result.type, "success");
  assert.equal(result.uid, UID);
  assert.equal(result.accountId, EMAIL);
});

test("the paste method rejects a callback address from an older sign-in link", async () => {
  const dirs = tempDirs();
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: desktopFetch(),
  });
  const method = plugin.auth.methods.find((item) => item.label.startsWith("粘贴回调地址"));
  const authorization = await method.authorize();

  const result = await authorization.callback(
    "http://127.0.0.1:1/callback?code=test-code&state=stale",
  );

  assert.equal(result.type, "failed");
  assert.match(result.error, /state/);
});
