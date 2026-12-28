import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  clearCloudConnection,
  cloudFetch,
  createCloudConnection,
  identityFromPrivateKey,
  loadOrCreatePluginDevice,
  makeSignedHeaders,
  normalizeRequestBody,
  probeCloud,
  relaySearch,
  registerPluginDevice,
  resetCloudCache,
  _internal,
} from "../src/cloud.mjs";
import { croliUserAgentFor } from "../src/ua.mjs";

const SPKI_P256_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex",
);
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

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
  const deviceId = crypto.createHash("sha256").update(point).digest("hex");
  return { b64, privateKey, deviceId };
}

function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function relayPayload() {
  return {
    resources: [
      {
        id: "deepseek-free-pool",
        name: "Croli 免费多模型",
        url: "https://ds.croli.net/v1",
        models: ["gpt-6.1-sol", "DeepSeek-V4.1-Flash"],
        status: "ok",
        sk: "csk_test_abcdefghijklmnopqrstuvwxyz",
      },
    ],
  };
}

function deviceRegistrationApi({ onRegister } = {}) {
  const challenge = "ab".repeat(32);
  return async (url, init) => {
    const address = String(url);
    const headers = new Headers(init.headers);
    assert.match(
      headers.get("user-agent"),
      /^Mozilla\/5\.0 .*Croli\/0\.0\.22/,
    );
    if (address.endsWith("/relay/api/device/challenge")) {
      return jsonResponse({ challenge, expiresIn: 120 });
    }
    if (address.endsWith("/relay/api/device/register")) {
      const body = JSON.parse(String(init.body));
      const publicKey = Buffer.from(body.publicKey, "base64url");
      assert.equal(body.deviceId, sha256(publicKey));
      assert.equal(body.challenge, challenge);
      const key = crypto.createPublicKey({
        key: Buffer.concat([SPKI_P256_PREFIX, publicKey]),
        format: "der",
        type: "spki",
      });
      const canonical = `croli-device-register\n${challenge}\n${body.machineHash}`;
      const verified = crypto.verify(
        "sha256",
        Buffer.from(canonical, "utf8"),
        { key, dsaEncoding: "der" },
        Buffer.from(body.signature, "base64url"),
      );
      assert.equal(verified, true);
      onRegister?.(body);
      return jsonResponse({ success: true, deviceId: body.deviceId });
    }
    throw new Error(`unexpected device API request: ${url}`);
  };
}

test("derives the Croli device id from a PKCS#8 P-256 key", () => {
  const key = makeDeviceKey();
  const identity = identityFromPrivateKey(key.b64);

  assert.equal(identity.deviceId, key.deviceId);
  assert.equal(identity.keyObject.asymmetricKeyType, "ec");
});

test("uses the Croli desktop UA system segment for each supported platform", () => {
  assert.match(croliUserAgentFor("darwin"), /Macintosh; Intel Mac OS X/);
  assert.match(croliUserAgentFor("win32"), /Windows NT 10\.0; Win64; x64/);
  assert.match(croliUserAgentFor("linux"), /X11; Linux x86_64/);
  for (const platform of ["darwin", "win32", "linux"]) {
    assert.match(croliUserAgentFor(platform), /Croli\/0\.0\.22/);
    assert.match(croliUserAgentFor(platform), /Electron\/44\.0\.0/);
  }
});

test("signs the exact Croli request message with ECDSA P-256 DER", () => {
  const key = makeDeviceKey();
  const identity = { keyObject: key.privateKey, deviceId: key.deviceId };
  const body = Buffer.from('{"model":"gpt-6.1-sol"}', "utf8");
  const headers = makeSignedHeaders({
    identity,
    apiKey: "csk_test_key",
    method: "POST",
    path: "/v1/chat/completions",
    body,
  });

  assert.equal(headers["x-croli-device-id"], key.deviceId);
  assert.match(headers["x-croli-timestamp"], /^\d{10}$/);
  assert.match(headers["x-croli-nonce"], /^[0-9a-f]{32}$/);

  const message = [
    "POST",
    "/v1/chat/completions",
    headers["x-croli-timestamp"],
    headers["x-croli-nonce"],
    crypto.createHash("sha256").update(body).digest("hex"),
    crypto
      .createHash("sha256")
      .update(Buffer.from("csk_test_key", "utf8"))
      .digest("hex"),
  ].join("\n");
  const verified = crypto.verify(
    "sha256",
    Buffer.from(message, "utf8"),
    {
      key: crypto.createPublicKey(key.privateKey),
      dsaEncoding: "der",
    },
    Buffer.from(headers["x-croli-signature"], "base64url"),
  );
  assert.equal(verified, true);
});

test("normalizes string, buffer and stream request bodies to exact bytes", async () => {
  const fromString = await normalizeRequestBody("你好");
  assert.ok(Buffer.isBuffer(fromString.body));
  assert.equal(fromString.bytes.toString("utf8"), "你好");

  const fromBuffer = await normalizeRequestBody(Buffer.from([1, 2, 3]));
  assert.deepEqual([...fromBuffer.bytes], [1, 2, 3]);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([4, 5]));
      controller.enqueue(new Uint8Array([6]));
      controller.close();
    },
  });
  const fromStream = await normalizeRequestBody(stream);
  assert.deepEqual([...fromStream.bytes], [4, 5, 6]);
});

test("cloud requests carry only Croli gateway headers and the device signature", async () => {
  const key = makeDeviceKey();
  const connection = {
    baseURL: "https://ds.croli.net/v1",
    apiKey: "csk_test_key",
    deviceId: key.deviceId,
    keyObject: key.privateKey,
  };
  let seen;
  const request = async (url, init) => {
    seen = { url: String(url), init };
    return jsonResponse({ ok: true });
  };

  const response = await cloudFetch(
    "https://ds.croli.net/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "undici",
        accept: "text/event-stream",
        "x-stainless-runtime": "node",
      },
      body: '{"model":"gpt-6.1-sol"}',
    },
    connection,
    { request },
  );

  assert.equal(response.status, 200);
  assert.equal(seen.url, "https://ds.croli.net/v1/chat/completions");
  assert.equal(seen.init.method, "POST");
  const headers = new Headers(seen.init.headers);
  assert.equal(headers.get("authorization"), "Bearer csk_test_key");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("accept-encoding"), "gzip, deflate, br");
  assert.match(headers.get("user-agent"), /^Mozilla\/5\.0 .*Croli\/0\.0\.22/);
  assert.equal(headers.get("accept"), null);
  assert.equal(headers.get("x-stainless-runtime"), null);
  assert.equal(headers.get("x-croli-device-id"), key.deviceId);
  assert.ok(headers.get("x-croli-signature"));
  assert.equal(
    Buffer.from(seen.init.body).toString("utf8"),
    '{"model":"gpt-6.1-sol"}',
  );
});

test("a stale local route is rewritten to the account's cloud route", async () => {
  const key = makeDeviceKey();
  const connection = {
    baseURL: "https://ds.croli.net/v1",
    apiKey: "csk_test_key",
    deviceId: key.deviceId,
    keyObject: key.privateKey,
  };
  let seenUrl;
  const request = async (url) => {
    seenUrl = String(url);
    return jsonResponse({ ok: true });
  };

  await cloudFetch(
    "http://127.0.0.1:18616/r/expired-route/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
    connection,
    { request },
  );

  assert.equal(seenUrl, "https://ds.croli.net/v1/chat/completions");
});

test("exchanges an account JWT for that account's own cloud key", async () => {
  resetCloudCache();
  const key = makeDeviceKey();
  const calls = [];
  const request = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init.headers) });
    if (String(url).endsWith("/relay/api/relay/search")) {
      return jsonResponse(relayPayload());
    }
    if (String(url).endsWith("/v1/models")) {
      return jsonResponse({ data: [{ id: "gpt-6.1-sol" }] });
    }
    throw new Error(`unexpected request: ${url}`);
  };

  const connection = await createCloudConnection(
    { uid: "user_cloud_one", accessToken: "jwt-cloud-one" },
    {
      request,
      deviceKey: key.b64,
      apiRequest: async () => {
        throw new Error("desktop device is already registered; must not create a plugin device");
      },
    },
  );

  const relayCall = calls.find((call) =>
    call.url.endsWith("/relay/api/relay/search"),
  );
  const modelCall = calls.find((call) => call.url.endsWith("/v1/models"));
  assert.equal(
    relayCall.url,
    "https://api.croli.net/relay/api/relay/search",
  );
  assert.equal(
    relayCall.headers.get("authorization"),
    "Bearer jwt-cloud-one",
  );
  assert.match(
    relayCall.headers.get("user-agent"),
    /^Mozilla\/5\.0 .*Croli\/0\.0\.22/,
  );
  assert.equal(
    relayCall.headers.get("x-croli-device-id"),
    null,
    "relay search must match Croli's web client and not require a device signature",
  );
  assert.equal(modelCall.headers.get("x-croli-device-id"), key.deviceId);
  assert.ok(modelCall.headers.get("x-croli-signature"));
  assert.equal(connection.baseURL, "https://ds.croli.net/v1");
  assert.equal(connection.apiKey, "csk_test_abcdefghijklmnopqrstuvwxyz");
  assert.deepEqual(connection.models, ["gpt-6.1-sol", "DeepSeek-V4.1-Flash"]);
  assert.equal(connection.deviceId, key.deviceId);
  assert.equal(connection.source, "cloud:device");

  clearCloudConnection({ uid: "user_cloud_one", accessToken: "jwt-cloud-one" });
});

test("relay search matches Croli's web client and is not device-signed", async () => {
  let headers;
  const request = async (_url, init) => {
    headers = new Headers(init.headers);
    return jsonResponse(relayPayload());
  };

  const relay = await relaySearch("jwt-web-client", { request });

  assert.equal(headers.get("authorization"), "Bearer jwt-web-client");
  assert.equal(headers.get("x-croli-device-id"), null);
  assert.equal(headers.get("x-croli-signature"), null);
  assert.equal(relay.apiKey, "csk_test_abcdefghijklmnopqrstuvwxyz");
});

test("keeps one plugin device key per Croli account in a 0600 file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-device-store-"));
  const first = loadOrCreatePluginDevice("user_store_a", {
    magpieConfigDir: dir,
  });
  const again = loadOrCreatePluginDevice("user_store_a", {
    magpieConfigDir: dir,
  });
  const other = loadOrCreatePluginDevice("user_store_b", {
    magpieConfigDir: dir,
  });

  assert.equal(first.deviceId, again.deviceId);
  assert.notEqual(first.deviceId, other.deviceId);
  const file = path.join(dir, "croli-bridge-device.json");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /access_token|refresh_token|eyJ/);
});

test("stores a Windows plugin device under APPDATA", () => {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "croli-win-appdata-"));
  const device = loadOrCreatePluginDevice("user_windows_store", {
    platform: "win32",
    env: { APPDATA: appData },
  });

  assert.equal(
    device.file,
    path.join(appData, "magpie", "croli-bridge-device.json"),
  );
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(device.file).mode & 0o777, 0o600);
  }
});

test("registers a plugin device with the Croli challenge signature", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-device-register-"));
  const device = loadOrCreatePluginDevice("user_device_register", {
    magpieConfigDir: dir,
  });
  let registered;
  const apiRequest = deviceRegistrationApi({
    onRegister(body) {
      registered = body;
    },
  });

  const result = await registerPluginDevice("jwt-device-register", device, {
    apiRequest,
  });

  assert.equal(result.registered, true);
  assert.equal(registered.deviceId, device.deviceId);
  assert.equal(registered.keyStorage, "keychain");
  assert.match(registered.deviceName, /Magpie/);
  const reloaded = loadOrCreatePluginDevice("user_device_register", {
    magpieConfigDir: dir,
  });
  assert.equal(reloaded.registered, true);
  assert.equal(reloaded.deviceId, device.deviceId);
});

test("falls back to a registered plugin device when no desktop key exists", async () => {
  resetCloudCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-plugin-cloud-"));
  let relayCalls = 0;
  let modelCalls = 0;
  let registrations = 0;
  const request = async (url, init) => {
    const address = String(url);
    if (address.endsWith("/relay/api/relay/search")) {
      relayCalls += 1;
      return jsonResponse(relayPayload());
    }
    if (address.endsWith("/v1/models")) {
      modelCalls += 1;
      const headers = new Headers(init.headers);
      assert.ok(headers.get("x-croli-device-id"));
      assert.ok(headers.get("x-croli-signature"));
      return jsonResponse({ data: [{ id: "gpt-6.1-sol" }] });
    }
    throw new Error(`unexpected cloud request: ${url}`);
  };
  const apiRequest = deviceRegistrationApi({
    onRegister() {
      registrations += 1;
    },
  });

  const connection = await createCloudConnection(
    { uid: "user_plugin_fallback", accessToken: "jwt-plugin-fallback" },
    { request, apiRequest, magpieConfigDir: dir, platform: "linux" },
  );

  assert.equal(registrations, 1);
  assert.equal(relayCalls, 2);
  assert.equal(modelCalls, 1);
  assert.equal(connection.source, "cloud:plugin-device");
  const stored = loadOrCreatePluginDevice("user_plugin_fallback", {
    magpieConfigDir: dir,
  });
  assert.equal(connection.deviceId, stored.deviceId);

  clearCloudConnection({
    uid: "user_plugin_fallback",
    accessToken: "jwt-plugin-fallback",
  });
});

test("falls back to a plugin device when the desktop device is rejected", async () => {
  resetCloudCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-desktop-reject-"));
  const desktop = makeDeviceKey();
  let modelCalls = 0;
  let registrations = 0;
  const request = async (url, init) => {
    const address = String(url);
    if (address.endsWith("/relay/api/relay/search")) {
      return jsonResponse(relayPayload());
    }
    if (address.endsWith("/v1/models")) {
      modelCalls += 1;
      const headers = new Headers(init.headers);
      if (headers.get("x-croli-device-id") === desktop.deviceId) {
        return jsonResponse({ error: "device_not_found" }, 403);
      }
      assert.ok(headers.get("x-croli-device-id"));
      return jsonResponse({ data: [{ id: "gpt-6.1-sol" }] });
    }
    throw new Error(`unexpected cloud request: ${url}`);
  };
  const apiRequest = deviceRegistrationApi({
    onRegister() {
      registrations += 1;
    },
  });

  const connection = await createCloudConnection(
    { uid: "user_desktop_reject", accessToken: "jwt-desktop-reject" },
    {
      request,
      apiRequest,
      deviceKey: desktop.b64,
      magpieConfigDir: dir,
      platform: "linux",
    },
  );

  assert.equal(modelCalls, 2);
  assert.equal(registrations, 1);
  assert.equal(connection.source, "cloud:plugin-device");
  assert.notEqual(connection.deviceId, desktop.deviceId);

  clearCloudConnection({
    uid: "user_desktop_reject",
    accessToken: "jwt-desktop-reject",
  });
});

test("a 401 from the relay search asks for a fresh web sign-in", async () => {
  resetCloudCache();
  const request = async () =>
    jsonResponse({ error: "unauthorized" }, 401, {
      "x-croli-device-auth": "unknown_device",
    });

  await assert.rejects(
    () => relaySearch("jwt-expired", { request }),
    /网页登录令牌已失效/,
  );
});

test("probes the cloud model catalog with the same signature", async () => {
  const key = makeDeviceKey();
  const connection = {
    baseURL: "https://ds.croli.net/v1",
    apiKey: "csk_test_key",
    deviceId: key.deviceId,
    keyObject: key.privateKey,
  };
  let seen;
  const request = async (url, init) => {
    seen = { url: String(url), headers: new Headers(init.headers) };
    return jsonResponse({ data: [{ id: "gpt-6.1-sol" }] });
  };

  const result = await probeCloud(connection, { request });

  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [{ id: "gpt-6.1-sol" }]);
  assert.equal(seen.url, "https://ds.croli.net/v1/models");
  assert.equal(seen.headers.get("authorization"), "Bearer csk_test_key");
  assert.match(seen.headers.get("user-agent"), /^Mozilla\/5\.0 .*Croli\/0\.0\.22/);
  assert.equal(seen.headers.get("x-croli-device-id"), key.deviceId);
  assert.ok(seen.headers.get("x-croli-signature"));
});

test("rejects a relay URL outside croli.net", async () => {
  const request = async () =>
    jsonResponse({
      resources: [
        {
          sk: "csk_test_abcdefghijklmnopqrstuvwxyz",
          url: "https://evil.example/v1",
        },
      ],
    });

  await assert.rejects(
    () => relaySearch("jwt-cloud", { request }),
    /必须使用 https:\/\/\*\.croli\.net/,
  );
});

test("redacts csk values from any diagnostic text", () => {
  assert.equal(
    _internal.redact("failed csk_abcdefghijklmnopqrstuvwxyz end"),
    "failed csk_*** end",
  );
});

test("the keychain is never touched when reusing the desktop key is switched off", () => {
  let asked = 0;
  assert.throws(
    () =>
      _internal.keyMaterial({
        env: {},
        platform: "darwin",
        skipKeychain: true,
        execFile: () => {
          asked += 1;
          return "x";
        },
      }),
    (error) => error.code === "CROLI_NO_DEVICE_KEY",
  );
  assert.equal(asked, 0);
});

test("a banned account is reported as banned and never registers another device", async () => {
  resetCloudCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-banned-"));
  const desktop = makeDeviceKey();
  let registrations = 0;
  const request = async (url) => {
    const address = String(url);
    if (address.endsWith("/relay/api/relay/search")) {
      return jsonResponse(relayPayload());
    }
    if (address.endsWith("/v1/models")) {
      return jsonResponse(
        { error: { message: "User has been banned (request id: x)" } },
        403,
      );
    }
    throw new Error(`unexpected cloud request: ${url}`);
  };
  const apiRequest = deviceRegistrationApi({
    onRegister() {
      registrations += 1;
    },
  });

  await assert.rejects(
    createCloudConnection(
      { uid: "user_banned", accessToken: "jwt-banned" },
      {
        request,
        apiRequest,
        deviceKey: desktop.b64,
        magpieConfigDir: dir,
        platform: "linux",
      },
    ),
    (error) => {
      assert.equal(error.code, "CROLI_ACCOUNT_BANNED");
      assert.equal(error.status, 403);
      assert.match(error.message, /封禁/);
      return true;
    },
  );
  assert.equal(registrations, 0);
});

test("a ban said by the relay search or the device registration is a ban too", async () => {
  const said = { error: { message: "User has been banned" } };
  const banned = (error) => error.code === "CROLI_ACCOUNT_BANNED" && error.status === 403;
  for (const status of [401, 403]) {
    resetCloudCache();
    let registrations = 0;
    await assert.rejects(
      createCloudConnection(
        { uid: `user_relay_banned_${status}`, accessToken: "jwt-banned" },
        {
          request: async () => jsonResponse(said, status),
          apiRequest: async () => {
            registrations += 1;
            return jsonResponse(said, status);
          },
          deviceKey: makeDeviceKey().b64,
          magpieConfigDir: fs.mkdtempSync(path.join(os.tmpdir(), "croli-banned-")),
          platform: "linux",
        },
      ),
      banned,
    );
    assert.equal(registrations, 0);
  }
  const device = loadOrCreatePluginDevice("user_register_banned", {
    magpieConfigDir: fs.mkdtempSync(path.join(os.tmpdir(), "croli-banned-")),
  });
  await assert.rejects(
    registerPluginDevice("jwt-banned", device, {
      apiRequest: async () => jsonResponse(said, 403),
    }),
    banned,
  );
});
