import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CroliBridgePlugin as CroliLocalPlugin } from "../index.mjs";
import { _internal, retryAfterMs } from "../src/provider.mjs";

const BASE = "http://127.0.0.1:18616/r/abc123/v1";
const KEY = "test-key-123456";

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.synthetic-signature`;
}

function accountToken(sub, exp = Math.floor(Date.now() / 1000) + 3600) {
  return makeJwt({ sub, exp, client_id: "client_synthetic" });
}

function makeDeviceKey() {
  const { privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const b64 = privateKey
    .export({ format: "der", type: "pkcs8" })
    .toString("base64");
  const jwk = crypto.createPublicKey(privateKey).export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return {
    b64,
    deviceId: crypto.createHash("sha256").update(point).digest("hex"),
  };
}

function cloudRelayResponse() {
  return new Response(
    JSON.stringify({
      resources: [
        {
          id: "deepseek-free-pool",
          url: "https://ds.croli.net/v1",
          models: ["gpt-6.1-sol", "DeepSeek-V4.1-Flash"],
          sk: "csk_test_plugin_abcdefghijklmnopqrstuvwxyz",
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function cloudOKResponse() {
  return new Response(JSON.stringify({ id: "chatcmpl-test" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function creditsOKResponse({ balance = 4900, remaining = 1750 } = {}) {
  return new Response(
    JSON.stringify({
      balance,
      trial: {
        active: true,
        dailyLimitCredits: 2000,
        usedCredits: 2000 - remaining,
        remainingCredits: remaining,
        nextResetAt: "2026-12-08T00:00:00.000Z",
        endsAt: "2026-12-15T00:00:00.000Z",
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function isCreditsRequest(url) {
  return String(url).includes("/credits/v1/account/balance");
}

function fakeFetch() {
  return async (url, init) => {
    assert.match(String(url), /\/models$/);
    assert.equal(init.headers.authorization, `Bearer ${KEY}`);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: [
            { id: "DeepSeek-V4.1-Flash" },
            { id: "gpt-5.6-luna" },
            { id: "gpt-6.1-sol" },
            { id: "claude-sonnet-5-5" },
            { id: "gpt-5.6-sol" },
            { id: "claude-opus-5.5" },
            { id: "bytedance-seed/seedream-5-5", supported_endpoint_types: [] },
          ],
        };
      },
    };
  };
}

function tempDirs(providers) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "croli-bridge-plugin-"));
  const magpie = path.join(root, "magpie");
  const croli = path.join(root, "croli");
  fs.mkdirSync(magpie);
  fs.mkdirSync(croli);
  if (providers) {
    fs.writeFileSync(path.join(magpie, "providers.json"), JSON.stringify({ providers }));
  }
  return { magpie, croli };
}

test("declares the provider and static models", async () => {
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    fetchImpl: fakeFetch(),
  });
  const cfg = {};
  plugin.config(cfg);

  assert.equal(_internal.PROVIDER, "croli-bridge");
  assert.equal(cfg.provider["croli-bridge"].api, _internal.DEFAULT_BASE);
  assert.equal(Object.keys(cfg.provider["croli-bridge"].models)[0], "gpt-6.1-sol");
  assert.ok(Object.keys(cfg.provider["croli-bridge"].models).length >= 3);
});

test("loader uses a verified local auth connection", async () => {
  const dirs = tempDirs();
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: fakeFetch(),
  });
  const loader = await plugin.auth.loader(async () => ({
    access: KEY,
    metadata: { baseURL: BASE },
  }));

  assert.equal(loader.baseURL, BASE);
  assert.equal(loader.apiKey, KEY);
});

test("free-trial-only blocks a chat when today's allowance is exhausted", async () => {
  const dirs = tempDirs();
  const sub = "user_free_quota_exhausted";
  const token = accountToken(sub);
  let chats = 0;
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: async (url) => {
      const address = String(url);
      if (address.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (isCreditsRequest(address)) {
        return creditsOKResponse({ balance: 983, remaining: 0 });
      }
      if (address.endsWith("/chat/completions")) {
        chats += 1;
        return cloudOKResponse();
      }
      throw new Error(`unexpected request: ${address}`);
    },
  });
  const auth = {
    access: KEY,
    uid: sub,
    metadata: {
      baseURL: BASE,
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const loader = await plugin.auth.loader(async () => auth);
  await assert.rejects(
    () =>
      loader.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"model":"gpt-6.1-sol"}',
      }),
    (error) => {
      assert.equal(error.code, "CROLI_FREE_QUOTA_EXHAUSTED");
      assert.equal(error.status, 429);
      assert.match(error.message, /免费额度/);
      return true;
    },
  );
  assert.equal(chats, 0);
});

test("free-trial-only blocks an account with a balance but no daily allowance", async () => {
  const dirs = tempDirs();
  const sub = "user_free_quota_missing";
  const token = accountToken(sub);
  let chats = 0;
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: async (url) => {
      const address = String(url);
      if (address.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (isCreditsRequest(address)) {
        return new Response(
          JSON.stringify({ balance: 5000, trial: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (address.endsWith("/chat/completions")) {
        chats += 1;
        return cloudOKResponse();
      }
      throw new Error(`unexpected request: ${address}`);
    },
  });
  const auth = {
    access: KEY,
    uid: sub,
    metadata: {
      baseURL: BASE,
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const loader = await plugin.auth.loader(async () => auth);
  await assert.rejects(
    () =>
      loader.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"model":"gpt-6.1-sol"}',
      }),
    (error) => {
      assert.equal(error.code, "CROLI_FREE_QUOTA_EXHAUSTED");
      assert.equal(error.status, 429);
      assert.match(error.message, /免费额度/);
      return true;
    },
  );
  assert.equal(chats, 0);
});

test("free-trial-only lets a chat through while the daily allowance remains", async () => {
  const dirs = tempDirs();
  const sub = "user_free_quota_available";
  const token = accountToken(sub);
  let chats = 0;
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: async (url) => {
      const address = String(url);
      if (address.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (isCreditsRequest(address)) {
        return creditsOKResponse({ balance: 5000, remaining: 100 });
      }
      if (address.endsWith("/chat/completions")) {
        chats += 1;
        return cloudOKResponse();
      }
      throw new Error(`unexpected request: ${address}`);
    },
  });
  const auth = {
    access: KEY,
    uid: sub,
    metadata: {
      baseURL: BASE,
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const loader = await plugin.auth.loader(async () => auth);
  const response = await loader.fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"model":"gpt-6.1-sol"}',
  });

  assert.equal(response.status, 200);
  assert.equal(chats, 1);
});

test("turning free-trial-only off allows an account to spend its credits", async () => {
  const dirs = tempDirs();
  const sub = "user_free_quota_off";
  const token = accountToken(sub);
  let chats = 0;
  const plugin = await CroliLocalPlugin(
    {
      magpie: {
        option(_provider, key) {
          return key === "free_trial_only" ? false : undefined;
        },
      },
    },
    {
      env: {},
      magpieConfigDir: dirs.magpie,
      croliDataDir: dirs.croli,
      processCandidates: [],
      fetchImpl: async (url) => {
        const address = String(url);
        if (address.endsWith("/models")) {
          return new Response(
            JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (isCreditsRequest(address)) {
          return new Response(
            JSON.stringify({ balance: 5000, trial: null }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (address.endsWith("/chat/completions")) {
          chats += 1;
          return cloudOKResponse();
        }
        throw new Error(`unexpected request: ${address}`);
      },
    },
  );
  const auth = {
    access: KEY,
    uid: sub,
    metadata: {
      baseURL: BASE,
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const loader = await plugin.auth.loader(async () => auth);
  const response = await loader.fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"model":"gpt-6.1-sol"}',
  });

  assert.equal(response.status, 200);
  assert.equal(chats, 1);
});

test("models read the live catalog and hide Luna by default", async () => {
  const dirs = tempDirs();
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    fetchImpl: fakeFetch(),
  });
  const models = await plugin.provider.models(null, {
    auth: { access: KEY, metadata: { baseURL: BASE } },
  });

  assert.ok(models["DeepSeek-V4.1-Flash"]);
  assert.ok(models["gpt-6.1-sol"]);
  assert.equal(models["gpt-5.6-luna"], undefined);
  assert.equal(models["bytedance-seed/seedream-5-5"], undefined);
  assert.deepEqual(Object.keys(models).slice(0, 3), [
    "gpt-6.1-sol",
    "claude-opus-5.5",
    "gpt-5.6-sol",
  ]);
  assert.equal(models["gpt-6.1-sol"].api.url, BASE);
});

test("a web-only account chats through its own cloud signature route", async () => {
  const dirs = tempDirs();
  const device = makeDeviceKey();
  let chatHeaders;
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    platform: "linux",
    deviceKey: device.b64,
    cloudRequest: async (url, init) => {
      if (String(url).includes("/relay/api/relay/search")) {
        return cloudRelayResponse();
      }
      if (String(url).endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      chatHeaders = new Headers(init.headers);
      return cloudOKResponse();
    },
    fetchImpl: async (url) => {
      if (isCreditsRequest(url)) return creditsOKResponse();
      throw new Error("a web-only account must not be probed");
    },
  });
  const auth = {
    access: "",
    uid: "user_web_cloud",
    metadata: {
      croliUserId: "user_web_cloud",
      croliAccessToken: "jwt-web-cloud",
      authSource: "oauth",
    },
  };

  const models = await plugin.provider.models(null, { auth });
  assert.deepEqual(Object.keys(models).sort(), [
    "DeepSeek-V4.1-Flash",
    "gpt-6.1-sol",
  ]);
  assert.equal(
    models["gpt-6.1-sol"].api.url,
    "https://ds.croli.net/v1",
  );

  const loader = await plugin.auth.loader(async () => auth);
  assert.equal(loader.baseURL, "https://ds.croli.net/v1");
  assert.equal(
    loader.apiKey,
    "csk_test_plugin_abcdefghijklmnopqrstuvwxyz",
  );

  const response = await loader.fetch(
    "https://ds.croli.net/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "undici",
        accept: "text/event-stream",
      },
      body: '{"model":"gpt-6.1-sol"}',
    },
  );
  assert.equal(response.status, 200);
  assert.equal(chatHeaders.get("authorization"), `Bearer ${loader.apiKey}`);
  assert.match(
    chatHeaders.get("user-agent"),
    /^Mozilla\/5\.0 .*Croli\/0\.0\.22/,
  );
  assert.equal(chatHeaders.get("accept"), null);
  assert.equal(chatHeaders.get("x-croli-device-id"), device.deviceId);
  assert.ok(chatHeaders.get("x-croli-signature"));
});

test("a web-only account without a desktop key registers its own chat device", async () => {
  const dirs = tempDirs();
  const challenge = "ab".repeat(32);
  let registration;
  let chatHeaders;
  let modelHeaders;
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    platform: "linux",
    cloudRequest: async (url, init) => {
      const address = String(url);
      if (address.endsWith("/relay/api/relay/search")) {
        return cloudRelayResponse();
      }
      if (address.endsWith("/v1/models")) {
        modelHeaders = new Headers(init.headers);
        return new Response(
          JSON.stringify({ data: [{ id: "gpt-6.1-sol" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      chatHeaders = new Headers(init.headers);
      return cloudOKResponse();
    },
    apiRequest: async (url, init) => {
      const address = String(url);
      if (address.endsWith("/relay/api/device/challenge")) {
        return new Response(
          JSON.stringify({ challenge, expiresIn: 120 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (address.endsWith("/relay/api/device/register")) {
        registration = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            success: true,
            deviceId: registration.deviceId,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`unexpected device API request: ${url}`);
    },
    fetchImpl: async (url) => {
      if (isCreditsRequest(url)) return creditsOKResponse();
      throw new Error("a web-only account must not be probed");
    },
  });
  const auth = {
    access: "",
    uid: "user_web_plugin_device",
    metadata: {
      croliUserId: "user_web_plugin_device",
      croliAccessToken: "jwt-web-plugin-device",
      authSource: "oauth",
    },
  };

  const models = await plugin.provider.models(null, { auth });
  assert.deepEqual(Object.keys(models).sort(), [
    "DeepSeek-V4.1-Flash",
    "gpt-6.1-sol",
  ]);
  assert.equal(
    models["gpt-6.1-sol"].api.url,
    "https://ds.croli.net/v1",
  );
  assert.equal(registration.keyStorage, "keychain");
  assert.match(registration.deviceName, /Magpie/);
  assert.ok(registration.publicKey);
  assert.ok(modelHeaders.get("x-croli-device-id"));
  assert.ok(modelHeaders.get("x-croli-signature"));

  const loader = await plugin.auth.loader(async () => auth);
  assert.equal(loader.baseURL, "https://ds.croli.net/v1");
  assert.equal(
    loader.apiKey,
    "csk_test_plugin_abcdefghijklmnopqrstuvwxyz",
  );
  const response = await loader.fetch(
    "https://ds.croli.net/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"model":"gpt-6.1-sol"}',
    },
  );
  assert.equal(response.status, 200);
  assert.equal(
    chatHeaders.get("x-croli-device-id"),
    registration.deviceId,
  );
  assert.ok(chatHeaders.get("x-croli-signature"));
  if (process.platform !== "win32") {
    assert.equal(
      fs.statSync(path.join(dirs.magpie, "croli-bridge-device.json")).mode & 0o777,
      0o600,
    );
  }
});

test("automatic sign-in imports a verified route from the Croli process", async () => {
  const dirs = tempDirs();
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [{ baseURL: BASE, apiKey: KEY, source: "process:test" }],
    fetchImpl: fakeFetch(),
  });
  const authorization = await plugin.auth.methods[0].authorize();
  const result = await authorization.callback();

  assert.equal(result.type, "success");
  assert.equal(result.access, KEY);
  assert.equal(result.metadata.baseURL, BASE);
});

test("two Croli desktop logins become two Magpie accounts", async () => {
  const dirs = tempDirs([{ id: "crolilocal", name: "CroliLocal", chat: BASE, key: KEY }]);
  let current = {
    sub: "user_switch_a",
    email: "switch-a@example.test",
  };
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/models")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { data: [{ id: "gpt-6.1-sol" }] };
        },
      };
    }
    assert.match(String(url), /oauth\/userinfo$/);
    return {
      ok: true,
      status: 200,
      async json() {
        return { sub: current.sub, email: current.email, name: current.sub };
      },
    };
  };
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [{ baseURL: BASE, apiKey: KEY, source: "process:test" }],
    fetchImpl,
  });

  fs.writeFileSync(
    path.join(dirs.croli, "auth.json"),
    JSON.stringify({
      access_token: accountToken(current.sub),
      refresh_token: "refresh-a",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
  const authorization = await plugin.auth.methods[0].authorize();
  const first = await authorization.callback();

  current = { sub: "user_switch_b", email: "switch-b@example.test" };
  fs.writeFileSync(
    path.join(dirs.croli, "auth.json"),
    JSON.stringify({
      access_token: accountToken(current.sub),
      refresh_token: "refresh-b",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    }),
  );
  const second = await (
    await plugin.auth.methods[0].authorize()
  ).callback();

  assert.equal(first.type, "success");
  assert.equal(second.type, "success");
  assert.equal(first.uid, "user_switch_a");
  assert.equal(second.uid, "user_switch_b");
  assert.equal(first.accountId, "switch-a@example.test");
  assert.equal(second.accountId, "switch-b@example.test");
  assert.notEqual(first.uid, second.uid);
});

test("usage reports the Croli credit balance from the saved account JWT", async () => {
  const dirs = tempDirs();
  const sub = "user_usage";
  const token = accountToken(sub);
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /\/credits\/v1\/account\/balance$/);
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          balance: 4900,
          trial: {
            active: true,
            dailyLimitCredits: 2000,
            usedCredits: 250,
            remainingCredits: 1750,
            nextResetAt: "2026-12-02T00:00:00.000Z",
            endsAt: "2026-12-08T00:00:00.000Z",
          },
        };
      },
    };
  };
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    fetchImpl,
  });
  const auth = {
    access: KEY,
    refresh: "refresh-usage",
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const usage = await plugin.auth.usage(async () => auth);

  assert.equal(usage.plan, "Croli");
  assert.equal(usage.balance, "4900 积分");
  assert.deepEqual(
    usage.windows.map((window) => window.name),
    ["今日免费额度", "积分余额"],
  );
  assert.equal(usage.windows[0].used, 12.5);
  assert.equal(usage.windows[0].amount, 250);
  assert.equal(usage.windows[1].balance, 4900);
  assert.equal(usage.windows[1].display, "4900 积分");
  assert.equal(usage.windows[1].aside, true);
  assert.equal("used" in usage.windows[1], false);
  assert.equal("amount" in usage.windows[1], false);
  assert.equal("limit" in usage.windows[1], false);
});

test("usage reports a signed-out Croli account instead of a raw HTTP 401", async () => {
  const dirs = tempDirs();
  const sub = "user_signed_out";
  const token = accountToken(sub);
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    const body = String(url);
    if (body.includes("/oauth/token")) {
      return {
        ok: false,
        status: 401,
        async json() {
          return { error: "invalid_grant" };
        },
      };
    }
    assert.match(body, /\/credits\/v1\/account\/balance$/);
    return {
      ok: false,
      status: 401,
      async json() {
        return {};
      },
    };
  };
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    fetchImpl,
  });
  const auth = {
    access: KEY,
    refresh: "refresh-signed-out",
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const usage = await plugin.auth.usage(async () => auth);

  assert.equal(usage.plan, "Croli");
  assert.deepEqual(usage.windows, []);
  assert.match(usage.error, /已退出 Croli 登录/);
  assert.doesNotMatch(usage.error, /HTTP 401/);

  const before = calls;
  const again = await plugin.auth.usage(async () => auth);
  assert.equal(again.error, usage.error);
  assert.equal(calls, before, "a signed-out account is not re-queried every time");
});

test("a signed-out web sign-in asks for authorization again", async () => {
  const dirs = tempDirs();
  const sub = "user_oauth_signed_out";
  const token = accountToken(sub);
  const fetchImpl = async (url) => {
    const body = String(url);
    if (body.includes("/oauth/token")) {
      return {
        ok: false,
        status: 401,
        async json() {
          return { error: "invalid_grant" };
        },
      };
    }
    assert.match(body, /\/credits\/v1\/account\/balance$/);
    return {
      ok: false,
      status: 401,
      async json() {
        return {};
      },
    };
  };
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    fetchImpl,
  });
  const auth = {
    access: "",
    refresh: "refresh-oauth-signed-out",
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      authSource: "oauth",
    },
  };

  const usage = await plugin.auth.usage(async () => auth);

  assert.equal(usage.plan, "Croli");
  assert.deepEqual(usage.windows, []);
  assert.match(usage.error, /网页授权已失效/);
  assert.match(usage.error, /登录 Croli 账号（网页授权）/);
  assert.doesNotMatch(usage.error, /HTTP 401/);
});

test("a re-signed account is not hidden by the previous signed-out cache", async () => {
  const dirs = tempDirs();
  const sub = "user_oauth_returned";
  const oldToken = accountToken(sub);
  const newToken = accountToken(sub, Math.floor(Date.now() / 1000) + 7200);
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    const authorization = String(init?.headers?.authorization ?? "");
    if (text.includes("/oauth/token")) {
      return {
        ok: false,
        status: 401,
        async json() {
          return { error: "invalid_grant" };
        },
      };
    }
    assert.match(text, /\/credits\/v1\/account\/balance$/);
    if (authorization === `Bearer ${oldToken}`) {
      return { ok: false, status: 401, async json() { return {}; } };
    }
    assert.equal(authorization, `Bearer ${newToken}`);
    return creditsOKResponse({ balance: 3210, remaining: 900 });
  };
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    fetchImpl,
  });
  const auth = {
    access: "",
    refresh: "refresh-returned",
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: oldToken,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      authSource: "oauth",
    },
  };

  const signedOut = await plugin.auth.usage(async () => auth);
  assert.match(signedOut.error, /网页授权已失效/);

  auth.metadata.croliAccessToken = newToken;
  auth.metadata.croliExpiresAt = new Date(
    Date.now() + 7200_000,
  ).toISOString();
  const returned = await plugin.auth.usage(async () => auth);

  assert.equal(returned.balance, "3210 积分");
  assert.equal(returned.error, undefined);
});

test("uses the matching Croli desktop account when the web token is revoked", async () => {
  const dirs = tempDirs();
  const sub = "user_desktop_same_account";
  const token = accountToken(sub);
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.endsWith("/api/desktop_auth_status")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { configured: true, account: { sub } };
        },
      };
    }
    if (text.endsWith("/api/credits_get_balance")) {
      return creditsOKResponse({ balance: 2100, remaining: 800 });
    }
    if (text.includes("/oauth/token")) {
      return {
        ok: false,
        status: 400,
        async json() {
          return { error: "invalid_grant" };
        },
      };
    }
    assert.match(text, /\/credits\/v1\/account\/balance$/);
    return { ok: false, status: 401, async json() { return {}; } };
  };
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    desktopApis: [
      { baseURL: "http://127.0.0.1:18616", token: "desktop-token-1234" },
    ],
    fetchImpl,
  });
  const auth = {
    access: "",
    refresh: "refresh-desktop-fallback",
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      authSource: "oauth",
    },
  };

  const usage = await plugin.auth.usage(async () => auth);

  assert.equal(usage.balance, "2100 积分");
  assert.equal(usage.error, undefined);
  assert.equal(usage.windows[0].name, "今日免费额度");
});

test("usage persists a rotated web refresh token through client.auth.set", async () => {
  const dirs = tempDirs();
  const sub = "user_oauth_renewed";
  const oldToken = accountToken(sub);
  const newToken = accountToken(sub, Math.floor(Date.now() / 1000) + 7200);
  const seen = [];
  const saved = [];
  const fetchImpl = async (url, init) => {
    const text = String(url);
    const authorization = String(init?.headers?.authorization ?? "");
    seen.push(`${text} ${authorization}`);

    if (text === "https://clerk.croli.net/oauth/token") {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: newToken,
            refresh_token: "refresh-rotated",
            expires_in: 7200,
          };
        },
      };
    }
    if (text === "https://clerk.croli.net/oauth/userinfo") {
      if (authorization === `Bearer ${oldToken}`) {
        return { ok: false, status: 401, async json() { return {}; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { sub, email: "renewed@example.test" };
        },
      };
    }
    assert.match(text, /\/credits\/v1\/account\/balance$/);
    if (authorization === `Bearer ${oldToken}`) {
      return { ok: false, status: 401, async json() { return {}; } };
    }
    assert.equal(authorization, `Bearer ${newToken}`);
    return {
      ok: true,
      status: 200,
      async json() {
        return { balance: 3210 };
      },
    };
  };
  const plugin = await CroliLocalPlugin(
    {
      client: {
        auth: {
          async set(value) {
            saved.push(value);
            return { data: true };
          },
        },
      },
    },
    {
      env: {},
      magpieConfigDir: dirs.magpie,
      croliDataDir: dirs.croli,
      fetchImpl,
    },
  );
  const auth = {
    access: "",
    refresh: "refresh-old",
    expires: Date.now() + 3600_000,
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: oldToken,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      authSource: "oauth",
    },
  };

  const usage = await plugin.auth.usage(async () => auth);

  assert.equal(usage.balance, "3210 积分");
  assert.equal(auth.refresh, "refresh-rotated");
  assert.equal(auth.metadata.croliAccessToken, newToken);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].path.id, "croli-bridge");
  assert.equal(saved[0].body.type, "oauth");
  assert.equal(saved[0].body.refresh, "refresh-rotated");
  assert.equal(saved[0].body.uid, sub);
  assert.equal(saved[0].body.metadata.croliAccessToken, newToken);
  assert.equal(saved[0].body.metadata.email, "renewed@example.test");
  assert.equal(
    seen.filter((line) => line.includes("/credits/v1/account/balance")).length,
    2,
  );
});

test("an account-bound auth never borrows another account's discovered route", async () => {
  const dirs = tempDirs([
    { id: "current-account", name: "CroliLocal", chat: BASE, key: KEY },
  ]);
  const probes = [];
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    fetchImpl: async (url) => {
      probes.push(String(url));
      const error = new Error("connect ECONNREFUSED 127.0.0.1:19999");
      error.code = "ECONNREFUSED";
      throw error;
    },
  });
  const oldAccount = {
    access: "old-route-key-123456",
    uid: "user_old_account",
    metadata: {
      croliUserId: "user_old_account",
      baseURL: "http://127.0.0.1:19999/r/old-account/v1",
    },
  };

  await assert.rejects(
    () => plugin.auth.loader(async () => oldAccount),
    (error) => error.code === "CROLI_NO_LOCAL_ROUTE",
  );
  assert.deepEqual(probes, [
    "http://127.0.0.1:19999/r/old-account/v1/models",
  ]);
});

test("a stale local route falls back to the same account's cloud route", async () => {
  const dirs = tempDirs();
  const device = makeDeviceKey();
  let chatURL = "";
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    processCandidates: [],
    platform: "linux",
    deviceKey: device.b64,
    cloudRequest: async (url) => {
      if (String(url).includes("/relay/api/relay/search")) {
        return cloudRelayResponse();
      }
      chatURL = String(url);
      return cloudOKResponse();
    },
    fetchImpl: async (url) => {
      if (isCreditsRequest(url)) return creditsOKResponse();
      const error = new Error("connect ECONNREFUSED 127.0.0.1:18616");
      error.code = "ECONNREFUSED";
      throw error;
    },
  });
  const auth = {
    access: KEY,
    uid: "user_cloud_fallback",
    metadata: {
      baseURL: BASE,
      croliUserId: "user_cloud_fallback",
      croliAccessToken: "jwt-cloud-fallback",
      authSource: "oauth",
    },
  };

  const loader = await plugin.auth.loader(async () => auth);
  assert.equal(loader.baseURL, "https://ds.croli.net/v1");

  const response = await loader.fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"model":"gpt-6.1-sol"}',
  });

  assert.equal(response.status, 200);
  assert.equal(chatURL, "https://ds.croli.net/v1/chat/completions");
});

test("refresh drops a stale local route and its obsolete key", async () => {
  const dirs = tempDirs();
  const sub = "user_stale_refresh";
  const token = accountToken(sub, Math.floor(Date.now() / 1000) + 12 * 3600);
  const plugin = await CroliLocalPlugin({}, {
    env: {},
    magpieConfigDir: dirs.magpie,
    croliDataDir: dirs.croli,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/models")) {
        const error = new Error("connect ECONNREFUSED 127.0.0.1:18616");
        error.code = "ECONNREFUSED";
        throw error;
      }
      assert.match(String(url), /oauth\/userinfo$/);
      return {
        ok: true,
        status: 200,
        async json() {
          return { sub, email: "stale-refresh@example.test" };
        },
      };
    },
  });
  const auth = {
    access: KEY,
    refresh: "refresh-stale",
    uid: sub,
    metadata: {
      baseURL: BASE,
      source: "magpie-auth",
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 12 * 3600_000).toISOString(),
      authSource: "oauth",
    },
  };

  const refreshed = await plugin.auth.refresh(auth);

  assert.equal(refreshed.access, "");
  assert.equal(refreshed.metadata.baseURL, undefined);
  assert.equal(refreshed.metadata.source, undefined);
  assert.equal(refreshed.metadata.croliUserId, sub);
});

test("checkin claims the daily task and exposes a manual card action", async () => {
  const dirs = tempDirs();
  const sub = "user_checkin";
  const token = accountToken(sub);
  let claims = 0;

  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.endsWith("/credits/v1/account/balance")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { balance: 5000 };
        },
      };
    }
    if (text === "https://ds.croli.net/credits/v1/ops/checkin") {
      claims += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            alreadyCheckedIn: false,
            creditsAwarded: 100,
            streak: { current: 4, longest: 4 },
          };
        },
      };
    }
    assert.equal(text, "https://ds.croli.net/credits/v1/ops/home");
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          enabled: true,
          programs: [
            {
              id: 1,
              key: "daily-checkin",
              status: "active",
              tasks: [
                {
                  id: 1,
                  key: "daily-checkin",
                  status: claims === 0 ? "in_progress" : "claimed",
                  progress: claims === 0 ? 0 : 1,
                  target: 1,
                  streak: { current: claims === 0 ? 3 : 4 },
                  milestones: [
                    {
                      index: 0,
                      status: claims === 0 ? "locked" : "claimed",
                      credits: 100,
                    },
                  ],
                },
              ],
            },
          ],
        };
      },
    };
  };

  const plugin = await CroliLocalPlugin(
    { magpie: { cardActions: true } },
    {
      env: {},
      magpieConfigDir: dirs.magpie,
      croliDataDir: dirs.croli,
      fetchImpl,
    },
  );
  const auth = {
    access: KEY,
    refresh: "refresh-checkin",
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const usage = await plugin.auth.usage(async () => auth);
  assert.deepEqual(usage.actions, [
    { id: "checkin", label: "立即签到" },
    { id: "first-chat", label: "领首次对话" },
  ]);

  const result = await plugin.auth.checkin(async () => auth);
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 100);
  assert.equal(result.streak, 4);
  assert.equal(claims, 1);
  assert.match(result.message, /签到成功，\+100 积分/);
});

test("the daily check-in never reports a chat that did not happen", async () => {
  const dirs = tempDirs();
  const sub = "user_daily_rewards";
  const token = accountToken(sub);
  let checkinPosted = false;
  let eventPosted = false;
  let eventCalls = 0;

  const fetchImpl = async (url, init) => {
    const text = String(url);
    if (text.endsWith("/credits/v1/account/balance")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { balance: 5000 };
        },
      };
    }
    if (text === "https://ds.croli.net/credits/v1/ops/checkin") {
      checkinPosted = true;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            alreadyCheckedIn: false,
            creditsAwarded: 100,
            streak: { current: 4, longest: 4 },
          };
        },
      };
    }
    if (text === "https://ds.croli.net/credits/v1/ops/events") {
      eventCalls += 1;
      const body = JSON.parse(init.body);
      assert.equal(body.eventKey, "agent_turn_completed");
      assert.equal(body.metadata.source, "task_center");
      eventPosted = true;
      return {
        ok: true,
        status: 200,
        async json() {
          return { accepted: true, autoGrantedCredits: 200 };
        },
      };
    }
    assert.equal(text, "https://ds.croli.net/credits/v1/ops/home");
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          enabled: true,
          programs: [
            {
              id: 1,
              key: "daily",
              status: "active",
              tasks: [
                {
                  id: 1,
                  key: "daily-checkin",
                  status: checkinPosted ? "claimed" : "in_progress",
                  progress: checkinPosted ? 1 : 0,
                  target: 1,
                  milestones: [
                    {
                      index: 0,
                      status: checkinPosted ? "claimed" : "locked",
                      credits: 100,
                    },
                  ],
                },
                {
                  id: 2,
                  key: "daily-first-chat",
                  status: eventPosted ? "claimed" : "in_progress",
                  progress: eventPosted ? 1 : 0,
                  target: 1,
                  claimMode: "auto",
                  periodKey: "2026-12-03",
                  milestones: [
                    {
                      index: 0,
                      status: eventPosted ? "claimed" : "locked",
                      credits: 200,
                    },
                  ],
                },
              ],
            },
          ],
        };
      },
    };
  };

  const plugin = await CroliLocalPlugin(
    { magpie: { cardActions: true } },
    {
      env: {},
      magpieConfigDir: dirs.magpie,
      croliDataDir: dirs.croli,
      fetchImpl,
    },
  );
  const auth = {
    access: KEY,
    uid: sub,
    metadata: {
      croliUserId: sub,
      croliAccessToken: token,
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };

  const result = await plugin.auth.checkin(async () => auth);

  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 100);
  assert.equal(result.streak, 4);
  assert.equal(checkinPosted, true);
  assert.match(result.message, /签到成功，\+100 积分/);

  const button = await plugin.auth.action(async () => auth, null, { id: "first-chat" });
  assert.match(button.message, /还没有通过插件聊过天/);
  assert.equal(eventPosted, false);
  assert.equal(eventCalls, 0);
});

function autoCheckinHarness({
  autoCheckin,
  failCheckin = false,
  tickMs = 0,
  optionValues = {},
  throttleMax,
} = {}) {
  const dirs = tempDirs();
  const sub = `user_auto_checkin_${Math.random().toString(36).slice(2)}`;
  const state = { chats: 0, checkins: 0, events: 0, asks: 0, clock: 1_000_000, sleeps: [] };
  const json = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const fetchImpl = async (url, init) => {
    const address = String(url);
    if (address.endsWith("/models")) return json({ data: [{ id: "gpt-6.1-sol" }] });
    if (address === "https://ds.croli.net/credits/v1/ops/checkin") {
      state.checkins += 1;
      return json({
        alreadyCheckedIn: false,
        creditsAwarded: 100,
        streak: { current: 1, longest: 1 },
      });
    }
    if (address === "https://ds.croli.net/credits/v1/ops/events") {
      state.events += 1;
      return json({ accepted: true, autoGrantedCredits: 200 });
    }
    if (address === "https://ds.croli.net/credits/v1/ops/home") {
      state.asks += 1;
      if (failCheckin) throw new Error("network down");
      const task = (id, key, done, credits) => ({
        id,
        key,
        status: done ? "claimed" : "in_progress",
        progress: done ? 1 : 0,
        target: 1,
        ...(key === "daily-first-chat"
          ? { claimMode: "auto", periodKey: "2026-12-10" }
          : {}),
        milestones: [{ index: 0, status: done ? "claimed" : "locked", credits }],
      });
      return json({
        enabled: true,
        programs: [
          {
            id: 1,
            key: "daily",
            status: "active",
            tasks: [
              task(1, "daily-checkin", state.checkins > 0, 100),
              task(2, "daily-first-chat", state.events > 0, 200),
            ],
          },
        ],
      });
    }
    if (isCreditsRequest(address)) {
      if (state.creditsDown) throw new Error("network down");
      return json({ balance: 5000, trial: null });
    }
    if (address.endsWith("/chat/completions")) {
      state.chats += 1;
      state.lastBody = init?.body;
      if (state.reply) return state.reply();
      if (state.limited) {
        return new Response('{"error":"slow down"}', {
          status: 429,
          headers: { "retry-after": "30" },
        });
      }
      return cloudOKResponse();
    }
    throw new Error(`unexpected request: ${address}`);
  };
  const values = {
    free_trial_only: false,
    auto_checkin: autoCheckin,
    ...optionValues,
  };
  const pluginPromise = CroliLocalPlugin(
    { magpie: { option: (_provider, key) => values[key] } },
    {
      env: {},
      magpieConfigDir: dirs.magpie,
      croliDataDir: dirs.croli,
      processCandidates: [],
      fetchImpl,
      now: () => state.clock,
      autoDailyTickMs: tickMs,
      throttleMax,
      sleep: async (ms) => {
        state.sleeps.push(ms);
        state.clock += ms;
      },
    },
  );
  const auth = {
    access: KEY,
    uid: sub,
    metadata: {
      baseURL: BASE,
      croliUserId: sub,
      croliAccessToken: accountToken(sub),
      croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };
  const chat = async (body = '{"model":"gpt-6.1-sol"}') => {
    const plugin = await pluginPromise;
    const loader = await plugin.auth.loader(async () => auth);
    const response = await loader.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    return response;
  };
  const listModels = async () => {
    const plugin = await pluginPromise;
    await plugin.provider.models({}, { auth });
    await new Promise((resolve) => setTimeout(resolve, 50));
  };
  const usage = async () => {
    const plugin = await pluginPromise;
    return plugin.auth.usage(async () => auth);
  };
  const press = async (id) => {
    const plugin = await pluginPromise;
    return plugin.auth.action(async () => auth, null, { id });
  };
  return { state, chat, listModels, usage, press };
}

const answered = () =>
  new Response('{"choices":[{"message":{"content":"hi"},"finish_reason":"stop"}]}', {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("checks in without any chat, as soon as Magpie asks for the models", async () => {
  const { state, listModels } = autoCheckinHarness();

  await listModels();
  assert.equal(state.chats, 0);
  assert.equal(state.checkins, 1);
  assert.equal(state.events, 0);
});

test("keeps checking by itself while Magpie stays open", async () => {
  const { state, listModels } = autoCheckinHarness({ tickMs: 10 });

  await listModels();
  const asked = state.asks;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(state.asks, asked);

  state.clock += 4 * 60 * 60 * 1000;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(state.asks > asked);
  assert.equal(state.chats, 0);
  assert.equal(state.checkins, 1);
});

test("the first chat checks in on its own, and later chats do not ask again", async () => {
  const { state, chat } = autoCheckinHarness();
  state.clock = Date.parse("2026-12-10T01:00:00Z");
  state.reply = answered;

  assert.equal((await chat()).status, 200);
  assert.equal(state.checkins, 1);
  assert.equal(state.events, 1);
  const asked = state.asks;

  assert.equal((await chat()).status, 200);
  state.clock += 2 * 60 * 60 * 1000;
  assert.equal((await chat()).status, 200);
  assert.equal(state.chats, 3);
  assert.equal(state.asks, asked);

  state.clock += 2 * 60 * 60 * 1000;
  await chat();
  assert.ok(state.asks > asked);
  assert.equal(state.checkins, 1);
  assert.equal(state.events, 1);
});

test("auto_checkin off leaves the check-in to Magpie", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false });

  assert.equal((await chat()).status, 200);
  assert.equal(state.chats, 1);
  assert.equal(state.asks, 0);
  assert.equal(state.checkins, 0);
});

test("a failed automatic check-in never fails the chat and is retried after 30 minutes", async () => {
  const { state, chat } = autoCheckinHarness({ failCheckin: true });

  assert.equal((await chat()).status, 200);
  const asked = state.asks;
  assert.ok(asked > 0);

  state.clock += 10 * 60 * 1000;
  assert.equal((await chat()).status, 200);
  assert.equal(state.asks, asked);

  state.clock += 25 * 60 * 1000;
  assert.equal((await chat()).status, 200);
  assert.ok(state.asks > asked);
  assert.equal(state.chats, 3);
  assert.equal(state.checkins, 0);
});

test("waits out Croli's Retry-After instead of sending more requests", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false });

  state.limited = true;
  assert.equal((await chat()).status, 429);
  assert.equal(state.chats, 1);

  state.limited = false;
  await assert.rejects(chat(), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "CROLI_RATE_LIMITED");
    assert.equal(error.retryAfter, 30);
    return true;
  });
  assert.equal(state.chats, 1);

  state.clock += 31_000;
  assert.equal((await chat()).status, 200);
  assert.equal(state.chats, 2);
});

test("reads Retry-After as seconds or a date, within sane bounds", () => {
  const at = Date.parse("2026-12-10T00:00:00Z");
  assert.equal(retryAfterMs("30", at), 30_000);
  assert.equal(retryAfterMs("Thu, 10 Dec 2026 00:01:00 GMT", at), 60_000);
  assert.equal(retryAfterMs("", at), 10_000);
  assert.equal(retryAfterMs("garbage", at), 10_000);
  assert.equal(retryAfterMs("86400", at), 300_000);
});

test("a banned account and a Croli outage are explained in plain words", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false });

  state.reply = () =>
    new Response('{"error":{"message":"User has been banned"}}', { status: 403 });
  const banned = await chat();
  assert.equal(banned.status, 403);
  const bannedBody = await banned.json();
  assert.equal(bannedBody.error.code, "CROLI_ACCOUNT_BANNED");
  assert.match(bannedBody.error.message, /封禁/);

  state.reply = () => new Response("error code: 1033", { status: 530 });
  const down = await chat();
  assert.equal(down.status, 503);
  assert.equal((await down.json()).error.code, "CROLI_UPSTREAM_DOWN");

  state.reply = () => new Response('{"error":"model not allowed"}', { status: 403 });
  const other = await chat();
  assert.equal(other.status, 403);
  assert.equal(await other.text(), '{"error":"model not allowed"}');
});

test("streaming chats ask for token usage unless the option is off", async () => {
  const on = autoCheckinHarness({ autoCheckin: false });
  await on.chat('{"model":"gpt-6.1-sol","stream":true}');
  assert.deepEqual(JSON.parse(on.state.lastBody).stream_options, {
    include_usage: true,
  });
  await on.chat('{"model":"gpt-6.1-sol"}');
  assert.equal(on.state.lastBody, '{"model":"gpt-6.1-sol"}');
  await on.chat('{"model":"gpt-6.1-sol","stream":true,"stream_options":{"include_usage":false}}');
  assert.equal(JSON.parse(on.state.lastBody).stream_options.include_usage, false);

  const off = autoCheckinHarness({
    autoCheckin: false,
    optionValues: { stream_usage: false },
  });
  await off.chat('{"model":"gpt-6.1-sol","stream":true}');
  assert.equal(off.state.lastBody, '{"model":"gpt-6.1-sol","stream":true}');
});

test("a burst of chats is queued instead of flooding Croli", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false, throttleMax: 2 });

  await chat();
  await chat();
  assert.deepEqual(state.sleeps, []);
  await chat();
  assert.deepEqual(state.sleeps, [60_000]);
  assert.equal(state.chats, 3);

  const off = autoCheckinHarness({
    autoCheckin: false,
    throttleMax: 1,
    optionValues: { request_throttle: false },
  });
  await off.chat();
  await off.chat();
  assert.deepEqual(off.state.sleeps, []);
});

test("a burst too large to queue is refused with a wait time", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false, throttleMax: 1 });
  state.clock = 5_000_000;
  const frozen = state.clock;
  const first = await chat();
  assert.equal(first.status, 200);
  // 让排队的请求不推进时钟，模拟同时涌入。
  const pending = [];
  for (let i = 0; i < 2; i += 1) {
    state.clock = frozen;
    pending.push(chat());
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  state.clock = frozen;
  await assert.rejects(chat(), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "CROLI_RATE_LIMITED");
    return true;
  });
  await Promise.all(pending);
});

test("the usage card keeps the last balance when Croli's credit API hiccups", async () => {
  const { state, usage } = autoCheckinHarness({ autoCheckin: false });

  const good = await usage();
  assert.equal(good.balance, "5000 积分");

  state.creditsDown = true;
  state.clock += 61_000;
  const stale = await usage();
  assert.equal(stale.balance, "5000 积分");
  assert.equal(stale.error, undefined);
});

test("the first-chat reward needs a chat that really finished", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false });

  await chat();
  assert.equal(state.events, 0, "an answer with no choices is not a chat");
  state.reply = () => new Response("oops", { status: 500 });
  await chat();
  assert.equal(state.events, 0);
  state.reply = answered;
  await chat();
  assert.equal(state.events, 1);
  assert.equal(state.checkins, 0);
});

test("the first-chat reward is looked at again on a new day", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false });
  state.reply = answered;
  state.clock = Date.parse("2026-12-10T15:50:00Z");

  await chat();
  const asked = state.asks;
  state.clock += 5 * 60_000;
  await chat();
  assert.equal(state.asks, asked);
  state.clock += 10 * 60_000; // 北京时间过了零点
  await chat();
  assert.ok(state.asks > asked);
});

test("with auto_first_chat off, only the button claims, and only after a chat", async () => {
  const { state, chat, press } = autoCheckinHarness({
    autoCheckin: false,
    optionValues: { auto_first_chat: false },
  });
  state.reply = answered;

  assert.match((await press("first-chat")).message, /还没有通过插件聊过天/);
  await chat();
  assert.equal(state.events, 0);
  assert.match((await press("first-chat")).message, /\+200 积分/);
  assert.equal(state.events, 1);
});

test("a ban answered with 401 is a ban, and a model refusal or an IP block is not", async () => {
  const { state, chat } = autoCheckinHarness({ autoCheckin: false });

  state.reply = () =>
    new Response('{"error":{"message":"User has been banned"}}', { status: 401 });
  const banned = await chat();
  assert.equal(banned.status, 403);
  assert.equal((await banned.json()).error.code, "CROLI_ACCOUNT_BANNED");

  for (const said of [
    '{"error":{"message":"User is banned from using this model"}}',
    "The owner of this website has banned your IP address",
  ]) {
    state.reply = () => new Response(said, { status: 403 });
    const other = await chat();
    assert.equal(other.status, 403);
    assert.equal(await other.text(), said);
  }
});

const FELL_BACK = Symbol.for("magpie.fellBack");
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy");

test("a failed model list tells Magpie to keep the last one, never an empty list", async () => {
  const outages = {
    gateway: async () => new Response("error code: 1033", { status: 530 }),
    offline: async () => {
      throw new Error("ECONNRESET");
    },
    noKey: async () =>
      new Response('{"resources":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  };
  for (const [name, cloudRequest] of Object.entries(outages)) {
    const dirs = tempDirs();
    const sub = `user_outage_${name}`;
    const plugin = await CroliLocalPlugin(
      { magpie: { option: () => false } },
      {
        env: {},
        magpieConfigDir: dirs.magpie,
        croliDataDir: dirs.croli,
        processCandidates: [],
        deviceKey: makeDeviceKey().b64,
        cloudRequest,
        apiRequest: cloudRequest,
        fetchImpl: async () => {
          throw new Error("offline");
        },
      },
    );
    const models = await plugin.provider.models(null, {
      auth: {
        access: "",
        uid: sub,
        metadata: {
          croliUserId: sub,
          croliAccessToken: accountToken(sub),
          croliExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
      },
    });
    assert.ok(Object.keys(models).length >= 5, name);
    assert.equal(models[FELL_BACK], true, name);
    assert.ok(models[FELL_BACK_WHY], name);
  }
});

test("a fetched model list is not marked as a fallback", async () => {
  const models = _internal.liveModels(["gpt-6.1-sol"], (_key, fallback) => fallback, BASE);
  assert.deepEqual(Object.keys(models), ["gpt-6.1-sol"]);
  assert.equal(models[FELL_BACK], undefined);
  const empty = _internal.liveModels([], (_key, fallback) => fallback, BASE);
  assert.equal(empty[FELL_BACK], true);
});

test("models carry their real windows, and unknown ones claim nothing", () => {
  const models = _internal.liveModels(
    [
      "claude-opus-5.5",
      "gpt-6.1-sol",
      "gemini-4-argon",
      "brand-new-model",
      { id: "DeepSeek-V4.1-Flash", context_length: 262144 },
    ],
    (_key, fallback) => fallback,
    BASE,
  );
  assert.equal(models["claude-opus-5.5"].limit.context, 1_000_000);
  assert.deepEqual(models["gpt-6.1-sol"].limit, {
    context: 1_050_000,
    input: 922_000,
    output: 64000,
  });
  assert.equal(models["DeepSeek-V4.1-Flash"].limit.context, 262144);
  assert.equal(models["gemini-4-argon"].name, "Gemini 4 Argon");
  assert.equal(models["gemini-4-argon"].capabilities.input.image, false);
  assert.equal(models["gemini-4-argon"].capabilities.attachment, false);
  assert.equal(models["claude-opus-5.5"].capabilities.input.image, true);
  assert.equal(models["brand-new-model"].limit.context, 0);
  assert.equal(models["brand-new-model"].capabilities.input.image, undefined);
  assert.ok(_internal.staticModels()["claude-sonnet-5"]);
  assert.equal(_internal.staticModels()["claude-sonnet-5-5"], undefined);
});
