import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import zlib from "node:zlib";

import { ACCOUNT_BANNED_MESSAGE, isAccountBanned } from "./ban.mjs";
import { croliUserAgent } from "./ua.mjs";

export const CLOUD_BASE = "https://ds.croli.net/v1";
export const CLOUD_API_BASE = "https://api.croli.net";
export const CLOUD_RELAY_SEARCH_URL =
  "https://api.croli.net/relay/api/relay/search";
export const CLOUD_DEVICE_CHALLENGE_URL =
  "https://api.croli.net/relay/api/device/challenge";
export const CLOUD_DEVICE_REGISTER_URL =
  "https://api.croli.net/relay/api/device/register";
export const CLOUD_KEYCHAIN_SERVICE = "croli";
export const CLOUD_KEYCHAIN_ACCOUNT = "secret:free-device-key";
export const CLOUD_DEVICE_KEY_ENV = "CROLI_DEVICE_KEY";
export const CLOUD_DEVICE_KEY_FILE_ENV = "CROLI_DEVICE_KEY_FILE";
export const CLOUD_DEVICE_STORE_ENV = "CROLI_DEVICE_STORE";
export const CLOUD_DEVICE_STORE_FILE = "croli-bridge-device.json";

const DEVICE_KEY_TIMEOUT_MS = 15_000;
const CLOUD_CONNECTION_TTL_MS = 10 * 60 * 1000;
const CLOUD_FAILURE_TTL_MS = 30 * 1000;
const CLOUD_REQUEST_TIMEOUT_MS = 180_000;
const CLOUD_API_TIMEOUT_MS = 20_000;
const CLOUD_HEADER_NAMES = new Set([
  "authorization",
  "content-type",
  "accept-encoding",
]);

const cloudAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 8,
});

let identityCache = null;
const connectionCache = new Map();
const failureCache = new Map();

export class CroliCloudError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "CroliCloudError";
    if (options.code) this.code = String(options.code);
    if (Number.isFinite(options.status)) this.status = options.status;
    if (options.cause) this.cause = options.cause;
  }
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function secret(value) {
  const valueText = String(value ?? "").trim();
  return valueText && valueText.length <= 8192 && !/[\u0000-\u001f\u007f]/.test(valueText)
    ? valueText
    : "";
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function redact(value) {
  return String(value ?? "").replace(/csk_[A-Za-z0-9_-]+/g, "csk_***");
}

function cloudHost(hostname) {
  return /(^|\.)croli\.net$/i.test(String(hostname ?? ""));
}

function normalizeURL(value, fallback = CLOUD_BASE) {
  let url;
  try {
    url = new URL(String(value ?? ""), fallback);
  } catch {
    throw new CroliCloudError("Croli 云端路由地址无效", {
      code: "CROLI_CLOUD_BAD_URL",
    });
  }
  if (url.protocol !== "https:" || !cloudHost(url.hostname)) {
    throw new CroliCloudError(
      "Croli 云端路由必须使用 https://*.croli.net，已拒绝把 Key 发往其他主机",
      { code: "CROLI_CLOUD_BAD_HOST" },
    );
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  return url;
}

function keyMaterial(options = {}) {
  if (text(options.deviceKey)) return text(options.deviceKey);

  const env = options.env ?? process.env;
  const fromEnv = text(env[CLOUD_DEVICE_KEY_ENV]);
  if (fromEnv) return fromEnv;

  const keyFile = text(env[CLOUD_DEVICE_KEY_FILE_ENV]);
  if (keyFile) {
    try {
      return fs.readFileSync(keyFile, "utf8").trim();
    } catch (error) {
      throw new CroliCloudError(
        `读不到 ${CLOUD_DEVICE_KEY_FILE_ENV} 指向的设备钥匙文件`,
        { code: "CROLI_NO_DEVICE_KEY", cause: error },
      );
    }
  }

  if (options.skipKeychain) {
    throw new CroliCloudError(
      "已在插件选项里关闭读取 Croli 客户端的设备钥匙",
      { code: "CROLI_NO_DEVICE_KEY" },
    );
  }

  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new CroliCloudError(
      "当前系统还不能自动读取 Croli 桌面端的设备钥匙。请让 Croli 桌面端保持登录该账号并使用本机路由，或设置 CROLI_DEVICE_KEY（PKCS#8 私钥）后再试。",
      { code: "CROLI_NO_DEVICE_KEY" },
    );
  }

  const exec = options.execFile ?? execFileSync;
  let output;
  try {
    output = exec(
      "/usr/bin/security",
      [
        "find-generic-password",
        "-s",
        CLOUD_KEYCHAIN_SERVICE,
        "-a",
        CLOUD_KEYCHAIN_ACCOUNT,
        "-w",
      ],
      {
        encoding: "utf8",
        timeout: options.keychainTimeoutMs ?? DEVICE_KEY_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      },
    );
  } catch (error) {
    throw new CroliCloudError(
      "读不到 Croli 桌面端的设备钥匙（macOS 钥匙串 croli / secret:free-device-key）。请确认 Croli 已在本机登录过这个账号；首次读取时可能需要在系统弹窗里允许。",
      { code: "CROLI_NO_DEVICE_KEY", cause: error },
    );
  }

  const material = String(output ?? "").trim();
  if (!material) {
    throw new CroliCloudError(
      "Croli 钥匙串里的设备钥匙是空的，请重新登录 Croli 桌面端后再试。",
      { code: "CROLI_NO_DEVICE_KEY" },
    );
  }
  return material;
}

function privateKeyFromMaterial(material) {
  const raw = text(material);
  if (!raw) {
    throw new CroliCloudError("设备钥匙为空", {
      code: "CROLI_NO_DEVICE_KEY",
    });
  }

  if (raw.includes("BEGIN PRIVATE KEY")) {
    try {
      return crypto.createPrivateKey(raw);
    } catch (error) {
      throw new CroliCloudError("设备钥匙 PEM 解析失败", {
        code: "CROLI_BAD_DEVICE_KEY",
        cause: error,
      });
    }
  }

  let der;
  try {
    const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
    der = Buffer.from(normalized, "base64");
  } catch (error) {
    throw new CroliCloudError("设备钥匙不是有效的 base64", {
      code: "CROLI_BAD_DEVICE_KEY",
      cause: error,
    });
  }
  if (der.length < 32) {
    throw new CroliCloudError("设备钥匙长度异常，无法解析", {
      code: "CROLI_BAD_DEVICE_KEY",
    });
  }

  try {
    return crypto.createPrivateKey({
      key: der,
      format: "der",
      type: "pkcs8",
    });
  } catch (error) {
    throw new CroliCloudError("设备钥匙不是有效的 PKCS#8 私钥", {
      code: "CROLI_BAD_DEVICE_KEY",
      cause: error,
    });
  }
}

export function identityFromPrivateKey(material) {
  const keyObject = privateKeyFromMaterial(material);
  const jwk = crypto.createPublicKey(keyObject).export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) {
    throw new CroliCloudError("Croli 设备钥匙不是 P-256 EC 私钥", {
      code: "CROLI_BAD_DEVICE_KEY",
    });
  }
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]);
  return {
    keyObject,
    deviceId: crypto.createHash("sha256").update(point).digest("hex"),
  };
}

export function readDeviceIdentity(options = {}) {
  const material = keyMaterial(options);
  const fingerprint = sha256(Buffer.from(material, "utf8"));
  if (identityCache?.fingerprint === fingerprint) return identityCache.identity;

  const identity = identityFromPrivateKey(material);
  identityCache = { fingerprint, identity };
  return identity;
}

export function resetCloudCache() {
  identityCache = null;
  connectionCache.clear();
  failureCache.clear();
}

function defaultMagpieConfigDir(options = {}) {
  const env = options.env ?? process.env;
  const configured = text(options.magpieConfigDir) || text(env.MAGPIE_CONFIG_DIR);
  if (configured) return configured;
  if ((options.platform ?? process.platform) === "win32") {
    return path.join(
      text(env.APPDATA) || path.join(os.homedir(), "AppData", "Roaming"),
      "magpie",
    );
  }
  return path.join(
    text(env.XDG_CONFIG_HOME) || path.join(os.homedir(), ".config"),
    "magpie",
  );
}

function deviceStorePath(options = {}) {
  const env = options.env ?? process.env;
  return (
    text(options.deviceStore) ||
    text(env[CLOUD_DEVICE_STORE_ENV]) ||
    path.join(defaultMagpieConfigDir(options), CLOUD_DEVICE_STORE_FILE)
  );
}

function accountStoreKey(uid) {
  return sha256(Buffer.from(String(uid ?? "unknown"), "utf8")).slice(0, 32);
}

function readDeviceStore(file) {
  try {
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      document &&
      typeof document === "object" &&
      document.devices &&
      typeof document.devices === "object" &&
      !Array.isArray(document.devices)
    ) {
      return { version: 1, ...document, devices: document.devices };
    }
  } catch {
    // 第一次运行或文件损坏：重新生成一把插件设备钥匙。
  }
  return { version: 1, devices: {} };
}

function writeDeviceStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      void 0;
    }
    throw new CroliCloudError("无法保存 Croli 插件设备钥匙", {
      code: "CROLI_DEVICE_STORE_WRITE",
      cause: error,
    });
  }
}

function deviceModelLabel() {
  return `Magpie plugin (${os.type()} ${os.release()}; ${os.arch()})`;
}

/**
 * 插件自己的 P-256 设备钥匙。它只在云端聊天需要时生成；默认先复用
 * Croli 桌面端钥匙，所以不会给已经登录过桌面端的账号多占一个设备位。
 * 每个 Croli 账号各有一把，避免 `device_account_limit` 把多个账号绑死
 * 在同一台“插件设备”上。
 */
export function loadOrCreatePluginDevice(uid, options = {}) {
  const storeFile = deviceStorePath(options);
  const storeKey = accountStoreKey(uid);
  const store = readDeviceStore(storeFile);
  const saved = store.devices[storeKey];

  if (saved?.privateKeyPem) {
    try {
      const identity = identityFromPrivateKey(saved.privateKeyPem);
      if (!saved.deviceId || saved.deviceId === identity.deviceId) {
        return {
          ...saved,
          deviceId: identity.deviceId,
          identity,
          file: storeFile,
          storeKey,
          store,
        };
      }
    } catch {
      // 私钥损坏，生成新的。
    }
  }

  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privateKeyPem = pair.privateKey
    .export({ format: "pem", type: "pkcs8" })
    .toString();
  const identity = identityFromPrivateKey(privateKeyPem);
  const jwk = pair.publicKey.export({ format: "jwk" });
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]).toString("base64url");

  const device = {
    version: 1,
    privateKeyPem,
    publicKey,
    deviceId: identity.deviceId,
    machineHash: sha256(`magpie|${os.hostname()}|${publicKey}`),
    deviceName: `${os.hostname() || "Magpie"} · Magpie`,
    deviceModel: deviceModelLabel(),
    registered: false,
    createdAt: new Date().toISOString(),
  };
  store.devices[storeKey] = device;
  writeDeviceStore(storeFile, store);
  return {
    ...device,
    identity,
    file: storeFile,
    storeKey,
    store,
  };
}

async function cloudApiRequest(url, body, accessToken, options = {}) {
  const token = secret(accessToken);
  if (!token) {
    throw new CroliCloudError("没有 Croli 登录令牌，无法调用设备接口", {
      code: "CROLI_NO_TOKEN",
    });
  }
  const request = options.apiRequest ?? httpsRequest;
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": croliUserAgent(options.env),
  });

  let response;
  try {
    response = await request(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(options.timeoutMs ?? CLOUD_API_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof CroliCloudError) throw error;
    throw new CroliCloudError(
      `连接 Croli 设备接口失败：${String(error?.message ?? error)}`,
      { code: "CROLI_DEVICE_NETWORK", cause: error },
    );
  }

  const raw = await response.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    // 错误响应可能不是 JSON；下面按状态码统一报错。
  }
  return {
    status: response.status,
    ok: response.ok,
    data,
    text: raw,
  };
}

/**
 * 复刻 Croli 桌面端的设备注册：
 *   POST /relay/api/device/challenge
 *   canonical = croli-device-register\n<challenge>\n<machineHash>
 *   POST /relay/api/device/register
 *
 * 这是“网页登录账号也能聊天”的关键。只拿 JWT 不做这一步时，从未在
 * 这台机器登录过桌面端的账号可能拿不到属于自己的 csk。
 */
export async function registerPluginDevice(accessToken, device, options = {}) {
  if (!device?.identity?.keyObject) {
    throw new CroliCloudError("缺少 Croli 插件设备身份，无法注册", {
      code: "CROLI_NO_DEVICE_KEY",
    });
  }

  const challengeResponse = await cloudApiRequest(
    CLOUD_DEVICE_CHALLENGE_URL,
    {},
    accessToken,
    options,
  );
  if (isAccountBanned(challengeResponse.status, challengeResponse.text)) {
    throw accountBanned();
  }
  const challenge = text(challengeResponse.data?.challenge);
  if (!challengeResponse.ok || !challenge) {
    const reason =
      text(challengeResponse.data?.error) || `HTTP ${challengeResponse.status}`;
    throw new CroliCloudError(
      `Croli 设备注册挑战失败：${reason}`,
      {
        code:
          challengeResponse.status === 401
            ? "CROLI_DEVICE_401"
            : "CROLI_DEVICE_CHALLENGE",
        status: challengeResponse.status,
      },
    );
  }

  const canonical = `croli-device-register\n${challenge}\n${device.machineHash}`;
  const signature = crypto
    .sign("sha256", Buffer.from(canonical, "utf8"), {
      key: device.identity.keyObject,
      dsaEncoding: "der",
    })
    .toString("base64url");

  const registerResponse = await cloudApiRequest(
    CLOUD_DEVICE_REGISTER_URL,
    {
      deviceId: device.deviceId,
      publicKey: device.publicKey,
      challenge,
      signature,
      keyStorage: "keychain",
      machineHash: device.machineHash,
      deviceName: device.deviceName,
      deviceModel: device.deviceModel,
    },
    accessToken,
    options,
  );

  if (isAccountBanned(registerResponse.status, registerResponse.text)) {
    throw accountBanned();
  }
  if (!registerResponse.ok || registerResponse.data?.success !== true) {
    const code =
      text(registerResponse.data?.error) || `http_${registerResponse.status}`;
    const message =
      code === "account_device_limit"
        ? "这个 Croli 账号已经绑定了 3 台设备。请先在 Croli 设置里移除一台旧设备，再重新登录这个账号。"
        : code === "device_account_limit"
          ? "这台设备已经绑定了太多 Croli 账号。请换一台设备，或先在 Croli 设置里清理旧账号。"
          : `Croli 设备注册失败：${code}`;
    throw new CroliCloudError(message, {
      code,
      status: registerResponse.status,
    });
  }

  const persisted = {
    version: device.version ?? 1,
    privateKeyPem: device.privateKeyPem,
    publicKey: device.publicKey,
    deviceId: registerResponse.data?.deviceId || device.deviceId,
    machineHash: device.machineHash,
    deviceName: device.deviceName,
    deviceModel: device.deviceModel,
    registered: true,
    createdAt: device.createdAt,
    registeredAt: new Date().toISOString(),
  };
  if (device.file && device.storeKey) {
    const store = readDeviceStore(device.file);
    store.devices[device.storeKey] = persisted;
    writeDeviceStore(device.file, store);
  }
  return { ...device, ...persisted, registered: true };
}

function bodyDigest(body) {
  return sha256(body ?? Buffer.alloc(0));
}

export function makeSignedHeaders({
  identity,
  apiKey = "",
  method = "POST",
  path,
  body,
}) {
  if (!identity?.keyObject || !identity?.deviceId) {
    throw new CroliCloudError("缺少 Croli 设备身份，无法签名", {
      code: "CROLI_NO_DEVICE_KEY",
    });
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString("hex");
  const keyHash = sha256(Buffer.from(String(apiKey ?? ""), "utf8"));
  const message = [
    String(method).toUpperCase(),
    String(path ?? ""),
    timestamp,
    nonce,
    bodyDigest(body),
    keyHash,
  ].join("\n");
  const signature = crypto
    .sign("sha256", Buffer.from(message, "utf8"), {
      key: identity.keyObject,
      dsaEncoding: "der",
    })
    .toString("base64url");
  return {
    "x-croli-device-id": identity.deviceId,
    "x-croli-timestamp": timestamp,
    "x-croli-nonce": nonce,
    "x-croli-signature": signature,
  };
}

export async function normalizeRequestBody(body) {
  if (body == null) return { bytes: Buffer.alloc(0), body: undefined };
  if (typeof body === "string") {
    const bytes = Buffer.from(body, "utf8");
    return { bytes, body: bytes };
  }
  if (Buffer.isBuffer(body)) return { bytes: body, body };
  if (body instanceof ArrayBuffer) {
    const bytes = Buffer.from(body);
    return { bytes, body: bytes };
  }
  if (ArrayBuffer.isView(body)) {
    const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    return { bytes, body: bytes };
  }
  if (body instanceof URLSearchParams) {
    const bytes = Buffer.from(body.toString(), "utf8");
    return { bytes, body: bytes };
  }
  if (
    typeof body.getReader === "function" ||
    typeof body[Symbol.asyncIterator] === "function"
  ) {
    const chunks = [];
    let total = 0;
    const push = (chunk) => {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > 32 * 1024 * 1024) {
        throw new CroliCloudError("请求体超过 32MB，无法签名", {
          code: "CROLI_BODY_TOO_LARGE",
        });
      }
      chunks.push(bytes);
    };
    if (typeof body.getReader === "function") {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        push(value);
      }
    } else {
      for await (const chunk of body) push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    return { bytes, body: bytes };
  }

  throw new CroliCloudError(
    "不支持的请求体类型，无法计算 Croli 请求签名",
    { code: "CROLI_BODY_UNSUPPORTED" },
  );
}

function headersObject(headers) {
  const out = {};
  for (const [name, value] of new Headers(headers ?? {})) {
    out[name] = value;
  }
  return out;
}

function nodeStreamToWeb(stream) {
  return new ReadableStream({
    start(controller) {
      let closed = false;
      const finish = (error) => {
        if (closed) return;
        closed = true;
        if (error) controller.error(error);
        else controller.close();
      };
      stream.on("data", (chunk) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
        } catch {
          finish();
          return;
        }
        if (controller.desiredSize != null && controller.desiredSize <= 0) {
          stream.pause();
        }
      });
      stream.on("end", () => finish());
      stream.on("error", (error) => finish(error));
      stream.on("close", () => finish());
    },
    pull() {
      stream.resume();
    },
    cancel() {
      try {
        stream.destroy();
      } catch {
        void 0;
      }
    },
  });
}

function decompressResponse(response) {
  const raw = String(response.headers["content-encoding"] ?? "")
    .trim()
    .toLowerCase();
  if (!raw || raw === "identity") return response;

  const codings = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .reverse();
  let stream = response;
  for (const coding of codings) {
    if (coding === "gzip" || coding === "x-gzip") {
      stream = stream.pipe(zlib.createGunzip());
    } else if (coding === "deflate") {
      stream = stream.pipe(zlib.createInflate());
    } else if (coding === "br") {
      stream = stream.pipe(zlib.createBrotliDecompress());
    } else {
      throw new CroliCloudError(`不支持的响应压缩格式：${coding}`, {
        code: "CROLI_BAD_ENCODING",
      });
    }
  }
  delete response.headers["content-encoding"];
  delete response.headers["content-length"];
  return stream;
}

export function httpsRequest(url, init = {}) {
  const target = normalizeURL(url);
  const method = String(init.method ?? "GET").toUpperCase();
  const body = init.body == null ? null : Buffer.from(init.body);
  const headers = headersObject(init.headers);
  if (body != null) headers["content-length"] = String(body.length);

  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        agent: cloudAgent,
        signal: init.signal,
      },
      (response) => {
        try {
          const stream = decompressResponse(response);
          const status = Number(response.statusCode) || 0;
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value == null) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(name, item);
            } else {
              responseHeaders.set(name, String(value));
            }
          }
          const hasBody = status !== 204 && status !== 304;
          resolve(
            new Response(hasBody ? nodeStreamToWeb(stream) : null, {
              status,
              statusText: response.statusMessage,
              headers: responseHeaders,
            }),
          );
        } catch (error) {
          reject(error);
        }
      },
    );
    request.setTimeout(CLOUD_REQUEST_TIMEOUT_MS, () => {
      request.destroy(
        new CroliCloudError("Croli 云端请求超时", {
          code: "CROLI_CLOUD_TIMEOUT",
        }),
      );
    });
    request.on("error", reject);
    if (body?.length) request.write(body);
    request.end();
  });
}

// 账号被封禁时换设备、重新注册都没用，必须和其他拒绝分开。
const accountBanned = () =>
  new CroliCloudError(ACCOUNT_BANNED_MESSAGE, {
    code: "CROLI_ACCOUNT_BANNED",
    status: 403,
  });

function relayResponseError(status, body, deviceAuth) {
  if (isAccountBanned(status, body)) return accountBanned();
  const reason = deviceAuth ? `（${deviceAuth}）` : "";
  if (status === 401) {
    return new CroliCloudError(
      "这个 Croli 账号的网页登录令牌已失效，无法建立聊天路由；请重新用网页授权登录这个账号。",
      { code: "CROLI_RELAY_401", status },
    );
  }
  if (status === 403) {
    return new CroliCloudError(
      `Croli 拒绝了这台设备的签名${reason}。插件会尝试注册自己的本机设备；如果仍失败，请在 Croli 设置里移除一台旧设备后重试。`,
      { code: "CROLI_RELAY_403", status },
    );
  }
  return new CroliCloudError(
    `Croli 聊天路由接口 HTTP ${status}：${redact(body).slice(0, 240)}`,
    { code: "CROLI_RELAY_ERROR", status },
  );
}

export async function relaySearch(accessToken, options = {}) {
  const token = secret(accessToken);
  if (!token) {
    throw new CroliCloudError("没有 Croli 登录令牌，无法换取聊天 Key", {
      code: "CROLI_NO_TOKEN",
    });
  }
  const request = options.request ?? httpsRequest;
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    accept: "application/json",
    "accept-encoding": "gzip, deflate, br",
    "user-agent": croliUserAgent(options.env),
  });

  let response;
  try {
    response = await request(CLOUD_RELAY_SEARCH_URL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });
  } catch (error) {
    if (error instanceof CroliCloudError) throw error;
    throw new CroliCloudError(
      `连接 Croli 聊天路由接口失败：${String(error?.message ?? error)}`,
      { code: "CROLI_RELAY_NETWORK", cause: error },
    );
  }

  const body = await response.text();
  if (!response.ok) {
    throw relayResponseError(
      response.status,
      body,
      response.headers.get("x-croli-device-auth"),
    );
  }

  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new CroliCloudError("Croli 聊天路由接口返回的不是 JSON", {
      code: "CROLI_RELAY_BAD_JSON",
    });
  }
  const rows = Array.isArray(data?.resources)
    ? data.resources
    : Array.isArray(data?.data)
      ? data.data
      : [];
  const pool = rows.find((row) => {
    const key = String(row?.sk ?? "");
    return key.startsWith("csk_") || key.length >= 16;
  });
  if (!pool?.sk) {
    throw new CroliCloudError(
      "登录成功，但这个账号没有可用的 Croli 免费池 Key。",
      { code: "CROLI_RELAY_NO_KEY" },
    );
  }

  const baseURL = normalizeURL(pool.url || CLOUD_BASE);
  return {
    baseURL: baseURL.toString().replace(/\/+$/, ""),
    apiKey: String(pool.sk),
    models: Array.isArray(pool.models) ? pool.models : [],
  };
}

export async function createCloudConnection(account, options = {}) {
  const token = secret(account?.accessToken);
  if (!token) {
    throw new CroliCloudError(
      "这个账号没有 Croli 网页登录令牌，无法使用云端聊天；请先做一次网页授权。",
      { code: "CROLI_NO_TOKEN" },
    );
  }
  const uid = secret(account?.uid) || "unknown";
  const cacheKey = `${uid}:${sha256(Buffer.from(token, "utf8")).slice(0, 16)}`;
  const now = Date.now();
  const cached = connectionCache.get(cacheKey);
  if (!options.force && cached && cached.until > now) return cached.connection;

  const failed = failureCache.get(cacheKey);
  if (!options.force && failed && failed.until > now) throw failed.error;

  try {
    const remember = (connection) => {
      connectionCache.set(cacheKey, {
        until: now + (options.ttlMs ?? CLOUD_CONNECTION_TTL_MS),
        connection,
      });
      failureCache.delete(cacheKey);
      return connection;
    };
    const tokenExpired = () =>
      new CroliCloudError(
        "这个 Croli 账号的网页登录令牌已失效，无法建立聊天路由；请重新用网页授权登录这个账号。",
        { code: "CROLI_RELAY_401", status: 401 },
      );
    const makeConnection = (relay, identity, source) => ({
      ...relay,
      deviceId: identity.deviceId,
      keyObject: identity.keyObject,
      identity,
      source,
    });

    // Croli 自己的网页端只带 Authorization 调 /relay/search；这里也
    // 不带设备签名，避免“设备还没注册”的账号被提前挡掉。
    let relay = null;
    try {
      relay = await relaySearch(token, options);
    } catch (error) {
      const status = Number(error?.status);
      const code = text(error?.code);
      if (
        status === 401 ||
        code === "CROLI_RELAY_401" ||
        code === "CROLI_ACCOUNT_BANNED"
      ) {
        throw error;
      }
      if (
        status !== 403 &&
        code !== "CROLI_RELAY_403" &&
        code !== "CROLI_RELAY_NO_KEY"
      ) {
        throw error;
      }
    }

    let desktopIdentity = null;
    try {
      desktopIdentity = readDeviceIdentity(options);
    } catch {
      desktopIdentity = null;
    }

    // 第一优先：复用 Croli 桌面端已经注册过的设备，不额外占设备位。
    if (desktopIdentity && relay) {
      const desktopConnection = makeConnection(
        relay,
        desktopIdentity,
        "cloud:device",
      );
      const probe = await probeCloud(desktopConnection, options);
      if (isAccountBanned(probe.status, probe.text)) throw accountBanned();
      if (probe.status === 401) throw tokenExpired();
      if (probe.status !== 403) return remember(desktopConnection);
      // 403 说明这个账号还没有绑定桌面端设备；继续走插件设备注册。
    }

    // 第二优先：插件自己的设备钥匙。只有桌面端设备不可用时才会创建，
    // 因此已有账号不会平白多出一个设备；新账号 / Windows 也能直接用。
    const pluginDevice = loadOrCreatePluginDevice(uid, options);
    if (!pluginDevice.registered || !relay) {
      const registered = await registerPluginDevice(token, pluginDevice, options);
      relay = await relaySearch(token, options);
      const pluginConnection = makeConnection(
        relay,
        registered.identity,
        "cloud:plugin-device",
      );
      const probe = await probeCloud(pluginConnection, options);
      if (isAccountBanned(probe.status, probe.text)) throw accountBanned();
      if (probe.status === 401) throw tokenExpired();
      if (probe.status !== 403) return remember(pluginConnection);
      throw new CroliCloudError(
        "Croli 已接受账号登录，但仍拒绝插件设备签名。请确认设备没有被 Croli 移除，或先在 Croli 设置里清理旧设备后重试。",
        { code: "CROLI_DEVICE_REJECTED", status: probe.status },
      );
    }

    const pluginConnection = makeConnection(
      relay,
      pluginDevice.identity,
      "cloud:plugin-device",
    );
    const probe = await probeCloud(pluginConnection, options);
    if (isAccountBanned(probe.status, probe.text)) throw accountBanned();
    if (probe.status === 401) throw tokenExpired();
    if (probe.status !== 403) return remember(pluginConnection);
    throw new CroliCloudError(
      "Croli 拒绝了插件设备签名。这个账号可能已在 Croli 设置里移除该设备；请重新登录这个账号，或清理旧设备后重试。",
      { code: "CROLI_DEVICE_REJECTED", status: probe.status },
    );
  } catch (error) {
    failureCache.set(cacheKey, {
      until: now + (options.failureTtlMs ?? CLOUD_FAILURE_TTL_MS),
      error,
    });
    throw error;
  }
}

export function clearCloudConnection(account) {
  const token = secret(account?.accessToken);
  if (!token) return;
  const uid = secret(account?.uid) || "unknown";
  const cacheKey = `${uid}:${sha256(Buffer.from(token, "utf8")).slice(0, 16)}`;
  connectionCache.delete(cacheKey);
  failureCache.delete(cacheKey);
}

function asURL(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input.url === "string") return input.url;
  return String(input);
}

function loopbackHost(hostname) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(
    String(hostname ?? ""),
  );
}

function cloudURLFor(target, baseURL) {
  const original = new URL(target, baseURL);
  if (cloudHost(original.hostname)) return original;
  if (!loopbackHost(original.hostname)) return null;

  const base = String(baseURL ?? CLOUD_BASE).replace(/\/+$/, "");
  let suffix = original.pathname;
  const v1 = suffix.indexOf("/v1/");
  if (v1 >= 0) suffix = suffix.slice(v1 + 3);
  else if (suffix === "/v1") suffix = "";
  if (!suffix.startsWith("/")) suffix = `/${suffix}`;

  const rewritten = new URL(`${base}${suffix}`);
  rewritten.search = original.search;
  return rewritten;
}

export async function cloudFetch(input, init, connection, options = {}) {
  const fallback = options.fallbackFetch ?? globalThis.fetch;
  const target = asURL(input);
  let url;
  try {
    url = cloudURLFor(target, connection?.baseURL ?? CLOUD_BASE);
  } catch {
    return fallback(input, init);
  }
  if (!url) return fallback(input, init);

  const request = options.request ?? httpsRequest;
  const requestObject = input instanceof Request ? input : null;
  const method = String(
    init?.method ?? requestObject?.method ?? "POST",
  ).toUpperCase();
  const sourceHeaders = new Headers(
    init?.headers ?? requestObject?.headers ?? undefined,
  );
  const bodySource =
    init?.body ??
    (requestObject ? await requestObject.arrayBuffer() : undefined);
  const { bytes, body } = await normalizeRequestBody(bodySource);

  const headers = new Headers();
  for (const name of CLOUD_HEADER_NAMES) {
    const value = sourceHeaders.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("user-agent", croliUserAgent(options.env));
  headers.set("authorization", `Bearer ${connection.apiKey}`);
  if (body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  if (!headers.has("accept-encoding")) {
    headers.set("accept-encoding", "gzip, deflate, br");
  }
  const signed = makeSignedHeaders({
    identity: connection,
    apiKey: connection.apiKey,
    method,
    path: url.pathname,
    body: bytes,
  });
  for (const [name, value] of Object.entries(signed)) headers.set(name, value);

  let response;
  try {
    response = await request(url.toString(), {
      ...init,
      method,
      headers,
      body: body ?? undefined,
      // 不给整条请求设总时限：长回答会流很久。卡住的连接由 httpsRequest 的
      // 空闲超时（CLOUD_REQUEST_TIMEOUT_MS 内一个字节都没来）掐断。
      signal:
        init?.signal ??
        requestObject?.signal ??
        (options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined),
    });
  } catch (error) {
    if (error instanceof CroliCloudError) throw error;
    throw new CroliCloudError(
      `Croli 云端请求失败：${String(error?.message ?? error)}`,
      { code: "CROLI_CLOUD_NETWORK", cause: error },
    );
  }

  if (response.status === 401 || response.status === 403) {
    options.onAuthFailure?.();
  }
  return response;
}

export async function probeCloud(connection, options = {}) {
  const request = options.request ?? httpsRequest;
  const baseURL = String(connection?.baseURL ?? CLOUD_BASE).replace(/\/+$/, "");
  const url = `${baseURL}/models`;
  const headers = new Headers({
    authorization: `Bearer ${connection.apiKey}`,
    "accept-encoding": "gzip, deflate, br",
    "user-agent": croliUserAgent(options.env),
  });
  const signed = makeSignedHeaders({
    identity: connection,
    apiKey: connection.apiKey,
    method: "GET",
    path: new URL(url).pathname,
    body: Buffer.alloc(0),
  });
  for (const [name, value] of Object.entries(signed)) headers.set(name, value);

  try {
    const response = await request(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000),
    });
    const body = await response.text();
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        models: [],
        text: redact(body).slice(0, 300),
      };
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return {
        ok: false,
        status: response.status,
        models: [],
        text: "模型接口返回的不是 JSON",
      };
    }
    return {
      ok: true,
      status: response.status,
      models: Array.isArray(data?.data) ? data.data : [],
      text: "",
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      models: [],
      text: String(error?.message ?? error).slice(0, 300),
    };
  }
}

export const _internal = {
  CLOUD_BASE,
  CLOUD_API_BASE,
  CLOUD_DEVICE_CHALLENGE_URL,
  CLOUD_DEVICE_REGISTER_URL,
  CLOUD_RELAY_SEARCH_URL,
  bodyDigest,
  cloudHost,
  deviceStorePath,
  identityFromPrivateKey,
  keyMaterial,
  loadOrCreatePluginDevice,
  makeSignedHeaders,
  normalizeRequestBody,
  normalizeURL,
  redact,
  registerPluginDevice,
};
