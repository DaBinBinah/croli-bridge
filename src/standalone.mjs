// 独立本地代理：不装 Magpie 也能把 Croli 当成 OpenAI 兼容接口用。
// 它复用 provider.mjs 的同一套钩子（登录、续期、设备签名、免费额度保护），
// 自己只负责三件事：把登录态存在本机文件里、起一个只听回环地址的 HTTP 服务、
// 校验进来的请求。
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createCroliProviderHooks } from "./provider.mjs";

export const DEFAULT_PORT = 18620;
export const DEFAULT_HOST = "127.0.0.1";
const PROVIDER = "croli-bridge";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const REFRESH_LEAD_MS = 5 * 60 * 1000;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function standaloneHome(env = process.env) {
  const configured = text(env.CROLI_BRIDGE_HOME);
  if (configured) return configured;
  if (process.platform === "win32") {
    return path.join(
      text(env.APPDATA) || path.join(os.homedir(), "AppData", "Roaming"),
      "croli-bridge",
    );
  }
  return path.join(
    text(env.XDG_CONFIG_HOME) || path.join(os.homedir(), ".config"),
    "croli-bridge",
  );
}

export function createAuthStore(dir) {
  const file = path.join(dir, "auth.json");
  return {
    file,
    read() {
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        return data && typeof data === "object" && !Array.isArray(data)
          ? data
          : null;
      } catch {
        return null;
      }
    },
    write(auth) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(auth, null, 2), { mode: 0o600 });
      fs.renameSync(temp, file);
    },
    clear() {
      fs.rmSync(file, { force: true });
    },
  };
}

function envFlag(value, fallback) {
  const raw = text(value).toLowerCase();
  if (!raw) return fallback;
  return !["0", "false", "no", "off"].includes(raw);
}

/**
 * 把 provider 钩子包成“单账号、文件存储”的运行时。
 */
export async function createStandaloneRuntime(options = {}) {
  const env = options.env ?? process.env;
  const store = options.store ?? createAuthStore(standaloneHome(env));
  const optionValues = {
    free_trial_only: envFlag(env.CROLI_BRIDGE_FREE_ONLY, true),
    auto_first_chat: envFlag(env.CROLI_BRIDGE_AUTO_FIRST_CHAT, true),
    show_unstable_models: envFlag(env.CROLI_BRIDGE_SHOW_UNSTABLE, false),
    ...(options.optionValues ?? {}),
  };

  const mergeAuth = (current, next) => ({
    ...(current ?? {}),
    ...next,
    metadata: next?.metadata ?? current?.metadata ?? {},
  });

  const hooks =
    options.hooks ??
    (await createCroliProviderHooks(
      {
        magpie: { option: (_provider, key) => optionValues[key] },
        client: {
          auth: {
            async set({ body } = {}) {
              if (body && typeof body === "object") {
                store.write(mergeAuth(store.read(), body));
              }
            },
          },
        },
      },
      {
        // 命令行登录要等人去另一台电脑上点授权，给足时间。
        oauthTimeoutMs: Number(env.CROLI_BRIDGE_LOGIN_TIMEOUT_MS) || 30 * 60 * 1000,
        ...(options.pluginOptions ?? {}),
        // 独立代理只用自己登录的账号，不去找本机 Croli 桌面端的路由。
        magpieConfigDir:
          options.pluginOptions?.magpieConfigDir ?? path.dirname(store.file),
      },
    ));

  let refreshing = null;
  const getAuth = async () => {
    const auth = store.read();
    if (!auth) return null;
    const expires = Number(auth.expires);
    if (!auth.refresh || !Number.isFinite(expires)) return auth;
    if (expires - Date.now() > REFRESH_LEAD_MS) return auth;
    refreshing ??= (async () => {
      try {
        const next = await hooks.auth.refresh(auth);
        if (next) store.write(mergeAuth(store.read() ?? auth, next));
      } catch {
        // 续期失败时保留旧登录态：令牌可能还没真正过期，
        // 真过期了上游会回 401，由请求路径给出明确错误。
      } finally {
        refreshing = null;
      }
    })();
    await refreshing;
    return store.read() ?? auth;
  };

  return { hooks, store, getAuth, optionValues };
}

export async function login(runtime, options = {}) {
  const paste = options.paste === true;
  const label = paste ? "粘贴回调地址" : "登录 Croli 账号（网页授权）";
  const method = runtime.hooks.auth.methods.find((item) =>
    item.label.startsWith(label),
  );
  if (!method) throw new Error("找不到登录方式");
  const flow = await method.authorize();
  options.onUrl?.(flow.url, flow.instructions);
  const code = paste ? await options.readCode?.() : undefined;
  const result = await flow.callback(code, { signal: options.signal });
  if (result?.type !== "success") {
    throw new Error(text(result?.error) || "Croli 登录失败");
  }
  const { type: _type, ...auth } = result;
  runtime.store.write({ type: "oauth", ...auth });
  return auth;
}

function isLoopbackBind(host) {
  return /^(?:127\.0\.0\.1|localhost|::1|\[::1\])$/i.test(String(host ?? ""));
}

function safeEqual(a, b) {
  const left = crypto.createHash("sha256").update(String(a)).digest();
  const right = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

function sendJSON(response, status, body, extra = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  response.end(payload);
}

function errorBody(message, type = "invalid_request_error", code) {
  return { error: { message, type, ...(code ? { code } : {}) } };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体超过 32MB"), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/**
 * 请求准入：
 * - 回环绑定时 Host 只能是 127.0.0.1 / localhost / [::1] 加本端口（防 DNS 重绑定）；
 * - 带 Origin 的请求一律拒绝，除非在白名单里（浏览器页面不能偷用本机代理）；
 * - POST 必须是 application/json（跨站表单发不出这个类型）；
 * - 配了 API Key 就必须带对。
 */
export function checkRequest(request, config) {
  const origin = request.headers.origin;
  if (origin !== undefined) {
    if (!config.allowedOrigins.includes(String(origin))) {
      return { status: 403, message: "Origin not allowed" };
    }
  }
  if (config.loopback) {
    const host = String(request.headers.host ?? "").toLowerCase();
    const allowed = ["127.0.0.1", "localhost", "[::1]"].map(
      (name) => `${name}:${config.port}`,
    );
    if (!allowed.includes(host)) {
      return { status: 403, message: "Host not allowed" };
    }
  }
  if (config.apiKey) {
    const header = String(request.headers.authorization ?? "");
    const given = header.replace(/^Bearer\s+/i, "");
    if (!given || !safeEqual(given, config.apiKey)) {
      return { status: 401, message: "Invalid API key", type: "authentication_error" };
    }
  }
  if (request.method === "POST") {
    const type = String(request.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (type !== "application/json") {
      return { status: 415, message: "Content-Type must be application/json" };
    }
  }
  return null;
}

export function createStandaloneServer(runtime, options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const apiKey = text(options.apiKey);
  const loopback = isLoopbackBind(host);
  if (!loopback && !apiKey) {
    throw new Error(
      "监听非回环地址时必须设置 API Key（--api-key 或 CROLI_BRIDGE_API_KEY），否则局域网里任何人都能用你的 Croli 账号。",
    );
  }
  const config = {
    loopback,
    apiKey,
    port: Number(options.port ?? DEFAULT_PORT),
    allowedOrigins: (options.allowedOrigins ?? []).map(String),
  };

  const handle = async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const route = url.pathname.replace(/\/+$/, "") || "/";
    const rejected = checkRequest(request, config);
    if (rejected) {
      sendJSON(
        response,
        rejected.status,
        errorBody(rejected.message, rejected.type),
      );
      return;
    }

    if (request.method === "GET" && (route === "/" || route === "/health")) {
      sendJSON(response, 200, { ok: true, signedIn: Boolean(runtime.store.read()) });
      return;
    }

    const auth = await runtime.getAuth();
    if (!auth) {
      sendJSON(
        response,
        401,
        errorBody(
          "croli-bridge 还没有登录 Croli 账号，请先运行 `croli-bridge login`。",
          "authentication_error",
        ),
      );
      return;
    }

    if (request.method === "GET" && /^\/(?:v1\/)?models$/.test(route)) {
      const models = await runtime.hooks.provider.models(null, { auth });
      sendJSON(response, 200, {
        object: "list",
        data: Object.keys(models).map((id) => ({
          id,
          object: "model",
          created: 0,
          owned_by: "croli",
        })),
      });
      return;
    }

    if (request.method === "POST" && /^\/(?:v1\/)?chat\/completions$/.test(route)) {
      const body = await readBody(request);
      let parsed;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        sendJSON(response, 400, errorBody("Request body is not valid JSON"));
        return;
      }
      // Magpie 会给模型加 “croli-bridge/” 前缀；直接调代理的客户端也可能带上。
      let outgoing = body;
      if (
        typeof parsed?.model === "string" &&
        parsed.model.startsWith(`${PROVIDER}/`)
      ) {
        parsed.model = parsed.model.slice(PROVIDER.length + 1);
        outgoing = Buffer.from(JSON.stringify(parsed), "utf8");
      }

      const loaded = await runtime.hooks.auth.loader(async () => auth);
      const abort = new AbortController();
      response.on("close", () => {
        if (!response.writableEnded) abort.abort();
      });
      const upstream = await loaded.fetch(
        `${String(loaded.baseURL).replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${loaded.apiKey}`,
          },
          body: outgoing,
          signal: abort.signal,
        },
      );
      const headers = {
        "content-type":
          upstream.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      response.writeHead(upstream.status, headers);
      if (!upstream.body) {
        response.end();
        return;
      }
      const reader = upstream.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          response.write(value);
        }
      } finally {
        response.end();
      }
      return;
    }

    sendJSON(response, 404, errorBody(`Unknown route: ${request.method} ${route}`));
  };

  return http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      const status = Number(error?.status);
      const code = text(error?.code);
      const http =
        status >= 400 && status < 600
          ? status
          : code === "CROLI_FREE_QUOTA_EXHAUSTED"
            ? 429
            : 502;
      sendJSON(
        response,
        http,
        errorBody(
          String(error?.message ?? error).slice(0, 500),
          http === 401 || http === 403
            ? "authentication_error"
            : http === 429
              ? "rate_limit_error"
              : "api_error",
          code || undefined,
        ),
      );
    });
  });
}
