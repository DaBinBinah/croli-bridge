import crypto from "node:crypto";
import http from "node:http";

import {
  CROLI_AUTHORIZE_URL,
  CROLI_TOKEN_URL,
  DEFAULT_CLERK_CLIENT_ID,
  fetchCredits,
  fetchCroliUserInfo,
  jwtExpiresAt,
  jwtSub,
} from "./account.mjs";
import { croliUserAgent } from "./ua.mjs";

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PATH = "/callback";
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
// Croli 桌面端 0.0.21 的授权 URL 使用 profile email offline_access；
// 不额外加 openid，保持和桌面端同一组参数。
const OAUTH_SCOPE = "profile email offline_access";

function base64url(buffer) {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function html(title, message) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${title}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 48px;">
<h2>${title}</h2>
<p>${message}</p>
</body>
</html>`;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server.address());
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, CALLBACK_HOST);
  });
}

export class CroliOAuthError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "CroliOAuthError";
    if (text(options.code)) this.code = text(options.code);
    if (Number.isFinite(options.status)) this.status = options.status;
  }
}

async function exchangeCode(options) {
  const response = await options.fetchImpl(CROLI_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": options.userAgent,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: options.clientId,
      code: options.code,
      code_verifier: options.verifier,
      redirect_uri: options.redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(options.timeoutMs ?? 20000),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const reason =
      text(data?.error_description) || text(data?.error) || `HTTP ${response.status}`;
    throw new CroliOAuthError(
      `Croli 授权换取令牌失败：${reason.slice(0, 200)}`,
      { code: data?.error, status: response.status },
    );
  }

  const accessToken = text(data?.access_token);
  const expiresIn = Number(data?.expires_in);
  if (!accessToken) {
    throw new CroliOAuthError("Croli 授权没有返回 access_token");
  }

  const expiresAt =
    (Number.isFinite(expiresIn) && expiresIn > 0
      ? Date.now() + expiresIn * 1000
      : 0) || jwtExpiresAt(accessToken);
  return {
    accessToken,
    refreshToken: text(data?.refresh_token),
    expiresAt,
  };
}

function abortError(signal) {
  const error = new Error(
    signal?.reason instanceof Error
      ? signal.reason.message
      : "Croli 登录已取消或超时",
  );
  error.name = "AbortError";
  return error;
}

function waitForAbort(signal) {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    signal.addEventListener("abort", () => reject(abortError(signal)), {
      once: true,
    });
  });
}

/**
 * 启动 Croli 的网页 OAuth 登录：
 *   浏览器打开 Clerk 授权页 -> 用户点 Allow -> Clerk 回调本机端口 -> 换 token。
 *
 * 这是“账号级”登录，不依赖 Croli 桌面端当前登录的是谁；因此可以在
 * 同一个 Magpie 里给多个 Croli 账号分别查积分。聊天用的本机路由仍然
 * 只从当前 Croli 桌面进程读取，两者在 provider.mjs 里按 uid 绑定。
 */
export async function startCroliOAuth(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("当前环境没有 fetch");

  const clientId = text(options.clientId) || DEFAULT_CLERK_CLIENT_ID;
  const timeoutMs =
    Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const userAgent = options.userAgent ?? croliUserAgent(options.env);
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(
    crypto.createHash("sha256").update(verifier).digest(),
  );
  const state = base64url(crypto.randomBytes(16));

  let settled = false;
  let resolveCode;
  let rejectCode;
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // complete() 可能永远不会被调用（例如 Magpie 在授权页就被取消）；
  // 预先挂一个空 catch，避免进程因未处理的 rejection 记日志。
  codePromise.catch(() => {});

  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    fn(value);
  };

  const server = http.createServer((request, response) => {
    let url;
    try {
      url = new URL(request.url ?? "/", `http://${CALLBACK_HOST}`);
    } catch {
      response.writeHead(400).end("bad request");
      return;
    }
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end("not found");
      return;
    }

    const error = text(url.searchParams.get("error"));
    const code = text(url.searchParams.get("code"));
    const gotState = text(url.searchParams.get("state"));
    const stateOk = gotState === state;

    let title;
    let message;
    if (error) {
      title = "Croli 授权未完成";
      message =
        error === "access_denied"
          ? "你取消了授权，可以关闭此页回到 Magpie。"
          : `Croli 返回了错误：${error}。可以关闭此页回到 Magpie 重试。`;
    } else if (!stateOk) {
      title = "Croli 授权校验失败";
      message = "回调地址里的 state 不匹配。请回到 Magpie 重新发起登录。";
    } else if (!code) {
      title = "Croli 授权未完成";
      message = "回调里没有授权码。请回到 Magpie 重试。";
    } else {
      title = "Croli 授权成功";
      message = "可以关闭此页，回到 Magpie。";
    }

    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(html(title, message));

    if (error) {
      settle(
        rejectCode,
        new CroliOAuthError(
          error === "access_denied" ? "你取消了 Croli 授权" : `Croli 授权失败：${error}`,
          { code: error },
        ),
      );
    } else if (!stateOk) {
      settle(rejectCode, new CroliOAuthError("Croli 授权回调的 state 不匹配"));
    } else if (!code) {
      settle(rejectCode, new CroliOAuthError("Croli 授权回调缺少 code"));
    } else {
      settle(resolveCode, code);
    }
  });

  let address;
  try {
    address = await listen(server, Number(options.port) > 0 ? Number(options.port) : 0);
  } catch (error) {
    throw new CroliOAuthError(
      `无法启动本机登录回调端口：${String(error?.message ?? error)}`,
    );
  }

  const redirectUri = `http://${CALLBACK_HOST}:${address.port}${CALLBACK_PATH}`;
  const url = `${CROLI_AUTHORIZE_URL}?${new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: OAUTH_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString()}`;

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try {
      server.close();
    } catch {
      // 已经关闭。
    }
  };

  const timer = setTimeout(() => {
    settle(rejectCode, new CroliOAuthError("Croli 登录等待超时，请重新发起登录"));
    try {
      server.close();
    } catch {
      // 已经关闭。
    }
  }, timeoutMs);
  timer.unref?.();

  let completion = null;
  const complete = ({ signal } = {}) => {
    if (completion) return completion;
    completion = (async () => {
      const code = await Promise.race([codePromise, waitForAbort(signal)]);
      const token = await exchangeCode({
        fetchImpl,
        clientId,
        code,
        verifier,
        redirectUri,
        userAgent,
        timeoutMs: 20000,
      });
      const uid = jwtSub(token.accessToken);
      if (!uid) {
        throw new CroliOAuthError("Croli 授权令牌里没有可用的账号 id");
      }

      const profile = await fetchCroliUserInfo(token.accessToken, {
        fetchImpl,
        timeoutMs: 8000,
      });
      const profileUid = text(profile?.sub);
      if (profileUid && profileUid !== uid) {
        throw new CroliOAuthError("Croli 账户资料与授权令牌不是同一个账号");
      }
      const email = text(profile?.email) || text(profile?.email_address);
      const name = text(profile?.name);

      // 授权成功还不够：直接查一次积分，确认这个令牌真的能用来查余额。
      const credits = await fetchCredits(token.accessToken, {
        fetchImpl,
        timeoutMs: 10000,
      });

      return {
        uid,
        email,
        name,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt: token.expiresAt,
        credits,
      };
    })().finally(close);
    return completion;
  };

  // 远程服务器 / 无桌面环境：浏览器在用户自己的电脑上，回调打不到这里的
  // 本机端口。用户把地址栏里的回调地址（或 code）粘贴回来，由 submit 喂给
  // 同一个 codePromise，后面的换 token 流程完全一致。
  const submit = (input) => {
    const raw = text(input);
    if (!raw) {
      throw new CroliOAuthError("没有收到回调地址或授权码");
    }
    let code = "";
    let gotState = "";
    let error = "";
    if (/^https?:\/\//i.test(raw) || raw.includes("code=") || raw.includes("error=")) {
      let params;
      try {
        params = /^https?:\/\//i.test(raw)
          ? new URL(raw).searchParams
          : new URLSearchParams(raw.replace(/^[^?]*\?/, ""));
      } catch {
        throw new CroliOAuthError("回调地址格式不对，请完整复制浏览器地址栏里的地址");
      }
      code = text(params.get("code"));
      gotState = text(params.get("state"));
      error = text(params.get("error"));
    } else if (raw.includes("|")) {
      [code, gotState] = raw.split("|").map((part) => part.trim());
    } else {
      code = raw;
    }
    if (error) {
      throw new CroliOAuthError(
        error === "access_denied" ? "你取消了 Croli 授权" : `Croli 授权失败：${error}`,
        { code: error },
      );
    }
    if (gotState && gotState !== state) {
      throw new CroliOAuthError(
        "回调地址里的 state 不匹配，请用这一次生成的登录链接重新授权",
      );
    }
    if (!code || /[\s\u0000-\u001f]/.test(code)) {
      throw new CroliOAuthError("回调地址里没有授权码 code");
    }
    settle(resolveCode, code);
  };

  return {
    url,
    redirectUri,
    state,
    complete,
    submit,
    close,
  };
}

