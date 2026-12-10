import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { croliUserAgent } from "./ua.mjs";

export const CROLI_USERINFO_URL = "https://clerk.croli.net/oauth/userinfo";
export const CROLI_TOKEN_URL = "https://clerk.croli.net/oauth/token";
export const CROLI_AUTHORIZE_URL = "https://clerk.croli.net/oauth/authorize";
export const CROLI_CREDITS_BALANCE_URL =
  "https://ds.croli.net/credits/v1/account/balance";

// Clerk 的公开 OAuth 客户端 id。优先使用 JWT 里的 client_id；这里只是旧 token
// 没有该字段时的兜底，和 Croli 官方插件使用的公开客户端一致。
export const DEFAULT_CLERK_CLIENT_ID = "znV4SkcUsY1AektQ";
const REFRESH_WINDOW_MS = 6 * 60 * 60 * 1000;
const RECOVERY_DIR_NAME = "croli-sessions";
const REFRESH_LOCK_TIMEOUT_MS = 30_000;
const REFRESH_LOCK_STALE_MS = 45_000;
const REFRESH_LOCK_RETRY_MS = 50;
const refreshLocks = new Map();

function secret(value) {
  const text = String(value ?? "").trim();
  return text && text.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(text) ? text : "";
}

export function decodeJwtPayload(token) {
  try {
    const part = String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const data = JSON.parse(Buffer.from(part, "base64").toString("utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

export function jwtSub(token) {
  return secret(decodeJwtPayload(token)?.sub);
}

export function jwtExpiresAt(token) {
  const exp = Number(decodeJwtPayload(token)?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

export function jwtIssuedAt(token) {
  const iat = Number(decodeJwtPayload(token)?.iat);
  return Number.isFinite(iat) && iat > 0 ? iat * 1000 : 0;
}

export function tokenFingerprint(token) {
  const value = secret(token);
  return value
    ? crypto.createHash("sha256").update(value).digest("hex").slice(0, 16)
    : "";
}

export function croliAccountLabel(uid, fallback = "") {
  const id = secret(uid);
  if (!id) return secret(fallback);
  return `Croli · ${id.slice(-6)}`;
}

function croliAuthDirs(options = {}) {
  if (options.croliDataDir) return [options.croliDataDir];

  const env = options.env ?? process.env;
  const dirs = [];
  if (env.CROLI_DATA_DIR) dirs.push(env.CROLI_DATA_DIR);
  if (env.APPDATA) {
    dirs.push(path.join(env.APPDATA, "croli"));
    dirs.push(path.join(env.APPDATA, "Croli"));
    dirs.push(path.join(env.APPDATA, "app.croli"));
  }
  if (env.LOCALAPPDATA) {
    dirs.push(path.join(env.LOCALAPPDATA, "app.croli"));
  }
  dirs.push(path.join(os.homedir(), ".config", "croli"));
  dirs.push(path.join(os.homedir(), ".config", "Croli"));
  if (process.platform === "darwin") {
    dirs.push(path.join(os.homedir(), "Library", "Application Support", "Croli"));
  }
  return [...new Set(dirs.filter(Boolean))];
}

export function croliAuthFiles(options = {}) {
  const env = options.env ?? process.env;
  if (options.authFile) return [options.authFile];
  if (env.CROLI_AUTH_FILE) return [env.CROLI_AUTH_FILE];
  return croliAuthDirs(options).map((dir) => path.join(dir, "auth.json"));
}

function recoveryCacheDir(options = {}) {
  if (options.cacheDir) return options.cacheDir;
  if (options.magpieConfigDir) {
    return path.join(options.magpieConfigDir, RECOVERY_DIR_NAME);
  }
  if (options.croliDataDir) {
    return path.join(options.croliDataDir, `.magpie-${RECOVERY_DIR_NAME}`);
  }
  const env = options.env ?? process.env;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const cacheHome = env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(cacheHome, "magpie");
}

function recoveryFile(uid, options = {}) {
  const id = crypto
    .createHash("sha256")
    .update(String(uid ?? ""))
    .digest("hex")
    .slice(0, 12);
  return path.join(recoveryCacheDir(options), `croli-session__${id}.json`);
}

export function recoverySessionFile(uid, options = {}) {
  return recoveryFile(uid, options);
}

function refreshLockFile(uid, options = {}) {
  return `${recoveryFile(uid, options)}.refresh-lock`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function removeStaleRefreshLock(file, staleMs, now) {
  try {
    const stat = fs.statSync(file);
    const age = now() - stat.mtimeMs;
    if (age <= staleMs) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Clerk rotates refresh tokens. Magpie's app host and `magpie quota` run in
 * different processes, so an in-memory lock is not enough: both can consume the
 * same one-time refresh token. The second request then reports the account as
 * signed out even though the first process already saved a valid replacement.
 */
async function withRefreshFileLock(uid, options, task) {
  const file = refreshLockFile(uid, options);
  const timeoutMs =
    Number(options.refreshLockTimeoutMs) > 0
      ? Number(options.refreshLockTimeoutMs)
      : REFRESH_LOCK_TIMEOUT_MS;
  const staleMs =
    Number(options.refreshLockStaleMs) > 0
      ? Number(options.refreshLockStaleMs)
      : REFRESH_LOCK_STALE_MS;
  const now = () => (options.clock ? options.clock() : Date.now());
  const owner = crypto.randomUUID();
  const deadline = now() + timeoutMs;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch {
    // The recovery write below will surface a useful failure if this is fatal.
  }

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({
            owner,
            pid: process.pid,
            startedAt: new Date(now()).toISOString(),
          }),
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      removeStaleRefreshLock(file, staleMs, now);
      if (now() >= deadline) {
        const busy = new Error(
          "另一个 Magpie 进程正在续期这个 Croli 账号，请稍后重试",
        );
        busy.code = "CROLI_REFRESH_BUSY";
        busy.retryable = true;
        throw busy;
      }
      await sleep(REFRESH_LOCK_RETRY_MS);
    }
  }

  try {
    return await task();
  } finally {
    try {
      const current = readJson(file);
      if (!current || current.owner === owner) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // A stale-lock sweep or process exit already removed it.
    }
  }
}

function readRecoverySession(uid, options = {}) {
  if (!uid) return null;
  try {
    const file = recoveryFile(uid, options);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || data.userId !== uid) return null;
    const accessToken = secret(data.access_token);
    if (!accessToken || jwtSub(accessToken) !== uid) return null;
    const stat = fs.statSync(file);
    return {
      accessToken,
      refreshToken: secret(data.refresh_token),
      expiresAt:
        Number(data.expires_at) > 0
          ? Number(data.expires_at) * 1000
          : jwtExpiresAt(accessToken),
      issuedAt: jwtIssuedAt(accessToken),
      refreshedAt:
        Date.parse(data.refreshed_at || "") ||
        Number(data.refreshed_at) * 1000 ||
        stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

function persistRecoverySession(uid, options, update) {
  if (!uid || !update?.accessToken || jwtSub(update.accessToken) !== uid) {
    return false;
  }
  const file = recoveryFile(uid, options);
  const temp = `${file}.magpie-${process.pid}-${crypto.randomUUID()}.tmp`;
  const now = Number(options.now) > 0 ? Number(options.now) : Date.now();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      temp,
      JSON.stringify(
        {
          userId: uid,
          access_token: update.accessToken,
          refresh_token: update.refreshToken || "",
          expires_at: Math.floor(Number(update.expiresAt) / 1000),
          refreshed_at: new Date(now).toISOString(),
        },
        null,
        2,
      ),
      { mode: 0o600, flag: "wx" },
    );
    fs.renameSync(temp, file);
    return true;
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      void 0;
    }
    return false;
  }
}

export function readCroliAuthDocument(options = {}) {
  for (const file of croliAuthFiles(options)) {
    try {
      const document = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!document || typeof document !== "object") continue;
      if (!secret(document.access_token)) continue;
      return { document, file };
    } catch {
      // 未登录或文件不存在；继续检查下一个候选路径。
    }
  }
  return null;
}

function accountFromDocument(document) {
  const accessToken = secret(document?.access_token);
  const uid = jwtSub(accessToken);
  if (!accessToken || !uid) return null;

  const expiresAt =
    Number(document?.expires_at) > 0
      ? Number(document.expires_at) * 1000
      : jwtExpiresAt(accessToken);
  return {
    uid,
    accountId: "",
    accessToken,
    refreshToken: secret(document?.refresh_token),
    expiresAt,
    issuedAt: jwtIssuedAt(accessToken),
    metadata: {
      croliUserId: uid,
      croliAccessToken: accessToken,
      ...(expiresAt
        ? { croliExpiresAt: new Date(expiresAt).toISOString() }
        : {}),
    },
  };
}

export function accountFromAuth(auth) {
  const metadata =
    auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
  const accessToken = secret(metadata.croliAccessToken);
  const uid = secret(metadata.croliUserId) || secret(auth?.uid) || jwtSub(accessToken);
  if (!uid) return null;

  const expiresAt =
    Date.parse(metadata.croliExpiresAt || "") || jwtExpiresAt(accessToken);
  return {
    uid,
    accountId: secret(metadata.accountLabel) || secret(metadata.email),
    accessToken,
    refreshToken: secret(auth?.refresh),
    expiresAt,
    issuedAt: jwtIssuedAt(accessToken),
    metadata,
  };
}

function withProfile(account, info) {
  if (!account) return null;
  const infoUserId = secret(info?.userId || info?.user_id);
  if (infoUserId && infoUserId !== account.uid) return account;

  const email = secret(info?.email) || secret(info?.email_address);
  const name = secret(info?.name);
  const accountId =
    email || name || account.accountId || croliAccountLabel(account.uid);
  return {
    ...account,
    accountId,
    metadata: {
      ...account.metadata,
      ...(email ? { email } : {}),
      ...(name ? { accountName: name } : {}),
      accountLabel: accountId,
    },
  };
}

export async function fetchCroliUserInfo(accessToken, options = {}) {
  const token = secret(accessToken);
  if (!token) throw new Error("Croli 登录态没有 access token");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("当前环境没有 fetch");

  const response = await fetchImpl(CROLI_USERINFO_URL, {
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "user-agent": croliUserAgent(options.env),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  });
  if (!response.ok) {
    const error = new Error(`Croli 账户资料接口 HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Croli 账户资料接口没有返回有效 JSON");
  }
  return data;
}

export const CROLI_CREDITS_BOOTSTRAP_URL =
  "https://ds.croli.net/credits/v1/account/bootstrap";

// 从没打开过官方客户端的新账号还没有积分账户，查余额会得到 404。
// 官方客户端登录后会先 POST 这个地址开通；这里只在遇到 404 时补这一步。
async function bootstrapCredits(token, fetchImpl, options) {
  const response = await fetchImpl(CROLI_CREDITS_BOOTSTRAP_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "user-agent": croliUserAgent(options.env),
    },
    signal: AbortSignal.timeout(options.timeoutMs ?? 10000),
  });
  await response.body?.cancel?.().catch(() => {});
  return response.ok;
}

export async function fetchCredits(accessToken, options = {}) {
  const token = secret(accessToken);
  if (!token) throw new Error("Croli 登录态没有 access token");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("当前环境没有 fetch");

  const readBalance = () =>
    fetchImpl(CROLI_CREDITS_BALANCE_URL, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": croliUserAgent(options.env),
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10000),
    });

  let response = await readBalance();
  if (response.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    const opened = await bootstrapCredits(token, fetchImpl, options).catch(
      () => false,
    );
    if (!opened) {
      const error = new Error(
        "这个 Croli 账号还没有开通积分账户，自动开通没有成功；请稍后重新登录，或先在 Croli 官网、客户端登录一次",
      );
      error.status = 404;
      error.code = "CROLI_CREDITS_NOT_READY";
      throw error;
    }
    response = await readBalance();
  }
  if (!response.ok) {
    const error = new Error(`Croli 积分接口 HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  const balance = Number(data?.balance);
  if (!Number.isFinite(balance)) {
    throw new Error("Croli 积分接口缺少有效 balance");
  }

  const trial =
    data?.trial && typeof data.trial === "object" && data.trial.active === true
      ? {
          active: true,
          dailyLimit: Number(data.trial.dailyLimitCredits),
          used: Number(data.trial.usedCredits),
          remaining: Number(data.trial.remainingCredits),
          nextResetAt: data.trial.nextResetAt,
          endsAt: data.trial.endsAt,
        }
      : null;
  return { balance, trial };
}

async function exchangeRefreshToken(refreshToken, accessToken, options = {}) {
  const token = secret(refreshToken);
  if (!token) throw new Error("Croli 登录态没有 refresh token");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const clientId =
    secret(decodeJwtPayload(accessToken)?.client_id) ||
    secret(options.clientId) ||
    DEFAULT_CLERK_CLIENT_ID;

  const response = await fetchImpl(CROLI_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": croliUserAgent(options.env),
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: token,
    }).toString(),
    signal: AbortSignal.timeout(options.timeoutMs ?? 15000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(
      data?.error_description || data?.error || `Croli 登录续期 HTTP ${response.status}`,
    );
    error.status = response.status;
    error.code = data?.error;
    throw error;
  }

  const access = secret(data?.access_token);
  const expiresIn = Number(data?.expires_in);
  if (!access || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("Croli 登录续期响应缺少 access_token 或 expires_in");
  }
  return {
    accessToken: access,
    refreshToken: secret(data?.refresh_token) || token,
    expiresAt: (options.now ?? Date.now()) + expiresIn * 1000,
  };
}

/**
 * 导入时读取本机当前登录账号。登录态过期时会先续期；读不到续期结果就保留
 * 旧 token，让调用方仍可使用本地路由，只是积分查询会显示未登录。
 */
export async function resolveCroliAccount(options = {}) {
  const found = readCroliAuthDocument(options);
  if (!found) return null;

  let account = accountFromDocument(found.document);
  if (!account) return null;

  if (
    account.refreshToken &&
    account.expiresAt > 0 &&
    account.expiresAt <= (options.now ?? Date.now()) + 60_000
  ) {
    try {
      const refreshed = await refreshCroliAccount(
        {
          uid: account.uid,
          refresh: account.refreshToken,
          metadata: account.metadata,
        },
        options,
      );
      if (refreshed) account = refreshed;
    } catch {
      // 续期失败不阻塞本地路由导入；积分查询会单独报错。
    }
  }

  try {
    const info = await fetchCroliUserInfo(account.accessToken, options);
    account = withProfile(account, info);
  } catch {
    // 账户资料只影响显示名，不影响聊天和本地路由。
  }
  return account;
}

function refreshedAccount(existing, renewed) {
  return {
    ...existing,
    accessToken: renewed.accessToken,
    refreshToken: renewed.refreshToken,
    expiresAt: renewed.expiresAt,
    issuedAt: jwtIssuedAt(renewed.accessToken),
    metadata: {
      ...existing.metadata,
      croliAccessToken: renewed.accessToken,
      croliExpiresAt: new Date(renewed.expiresAt).toISOString(),
    },
  };
}

function newerAccountSession(candidate, current) {
  if (!candidate?.accessToken || candidate.accessToken === current.accessToken) {
    return false;
  }
  const candidateIssuedAt =
    candidate.issuedAt || jwtIssuedAt(candidate.accessToken);
  const currentIssuedAt =
    current.issuedAt || jwtIssuedAt(current.accessToken);
  if (
    candidateIssuedAt &&
    currentIssuedAt &&
    candidateIssuedAt !== currentIssuedAt
  ) {
    return candidateIssuedAt > currentIssuedAt;
  }
  if (candidate.expiresAt && current.expiresAt) {
    return candidate.expiresAt > current.expiresAt;
  }
  return Number(candidate.refreshedAt) > Number(current.refreshedAt);
}

function adoptRecoveredSession(existing, recovered) {
  return {
    ...existing,
    accessToken: recovered.accessToken,
    refreshToken: recovered.refreshToken || existing.refreshToken,
    expiresAt: recovered.expiresAt,
    issuedAt: recovered.issuedAt || jwtIssuedAt(recovered.accessToken),
    metadata: {
      ...existing.metadata,
      croliAccessToken: recovered.accessToken,
      croliExpiresAt: new Date(recovered.expiresAt).toISOString(),
    },
  };
}

async function refreshCroliAccountUnlocked(auth, options = {}) {
  const now = options.now ?? Date.now();
  const existing = accountFromAuth(auth);
  if (!existing?.uid) return null;

  const recovered = readRecoverySession(existing.uid, options);
  let current = existing;
  let recoveredIsNewer = false;
  if (
    recovered &&
    recovered.accessToken === current.accessToken &&
    recovered.refreshToken &&
    recovered.refreshToken !== current.refreshToken
  ) {
    current = {
      ...current,
      refreshToken: recovered.refreshToken,
    };
  }
  if (
    recovered &&
    newerAccountSession(recovered, current) &&
    recovered.expiresAt > now + 60_000
  ) {
    current = adoptRecoveredSession(current, recovered);
    recoveredIsNewer = true;
  }

  const found = readCroliAuthDocument(options);
  const desktop =
    found && jwtSub(found.document.access_token) === current.uid
      ? accountFromDocument(found.document)
      : null;

  // 官方客户端可能已经先续过。它的 access token 更新且未过期时直接采用，
  // 不再消耗一次性的 refresh_token。
  if (
    desktop?.accessToken &&
    desktop.accessToken !== current.accessToken &&
    desktop.expiresAt > now + 60_000
  ) {
    try {
      const info = await fetchCroliUserInfo(desktop.accessToken, options);
      const account = withProfile(desktop, info);
      persistRecoverySession(current.uid, options, account);
      return account;
    } catch {
      return desktop;
    }
  }

  // A concurrent Magpie process already rotated the token. Do not rotate it a
  // second time just because the replacement has less than six hours left.
  if (recoveredIsNewer) {
    try {
      const info = await fetchCroliUserInfo(current.accessToken, options);
      return withProfile(current, info);
    } catch (error) {
      if (error?.status !== 401 && error?.status !== 403) return current;
    }
  }

  // 还有 6 小时以上有效期时不主动轮换，避免 Magpie 提前调用 refresh 造成抖动。
  // 但用户信息接口返回 401/403 时必须继续走 refresh，不能把已吊销的 token
  // 当成“还没过期”直接返回。
  if (!options.force && current.expiresAt > now + REFRESH_WINDOW_MS) {
    try {
      const info = await fetchCroliUserInfo(current.accessToken, options);
      return withProfile(current, info);
    } catch (error) {
      if (error?.status !== 401 && error?.status !== 403) return current;
    }
  }

  const candidates = [
    recovered?.accessToken === current.accessToken
      ? recovered.refreshToken
      : "",
    current.refreshToken,
    recovered?.refreshToken,
    desktop?.refreshToken,
  ].filter((value, index, all) => value && all.indexOf(value) === index);
  if (candidates.length === 0) {
    throw new Error("Croli 登录态没有 refresh token，请重新登录这个账号");
  }

  let renewed = null;
  let lastError = null;
  for (const refreshToken of candidates) {
    try {
      renewed = await exchangeRefreshToken(
        refreshToken,
        current.accessToken,
        { ...options, now },
      );
      break;
    } catch (error) {
      lastError = error;
      if (error?.code !== "invalid_grant") throw error;
    }
  }
  if (!renewed) {
    // Another process may have won the refresh race after we started, or the
    // official client may have signed in again. Its replacement is persisted
    // before this failure, so prefer that session instead of reporting the
    // whole account as signed out.
    const latestRecovery = readRecoverySession(current.uid, options);
    if (
      latestRecovery &&
      latestRecovery.expiresAt > now + 60_000 &&
      newerAccountSession(latestRecovery, current)
    ) {
      const account = adoptRecoveredSession(current, latestRecovery);
      try {
        const info = await fetchCroliUserInfo(account.accessToken, options);
        return withProfile(account, info);
      } catch {
        return account;
      }
    }

    const latestFound = readCroliAuthDocument(options);
    const latestDesktop =
      latestFound && jwtSub(latestFound.document.access_token) === current.uid
        ? accountFromDocument(latestFound.document)
        : null;
    if (
      latestDesktop?.accessToken &&
      latestDesktop.expiresAt > now + 60_000 &&
      newerAccountSession(latestDesktop, current)
    ) {
      persistRecoverySession(current.uid, options, latestDesktop);
      return latestDesktop;
    }

    if (lastError) {
      lastError.signIn = "expired";
      throw lastError;
    }
    throw new Error("Croli 登录态续期失败，请重新登录这个账号");
  }

  if (jwtSub(renewed.accessToken) !== current.uid) {
    throw new Error("Croli 续期返回了其他账号的登录态");
  }

  let account = refreshedAccount(current, renewed);
  persistRecoverySession(current.uid, options, account);
  try {
    const info = await fetchCroliUserInfo(account.accessToken, options);
    account = withProfile(account, info);
  } catch {
    // 资料接口失败不影响续期。
  }
  return account;
}

/**
 * Magpie auth.refresh 的账户部分：优先复用按 uid 隔离的恢复文件，其次才读
 * 官方客户端 auth.json。刷新得到的新 refresh_token 只写插件自己的恢复文件，
 * 绝不写回共享的 Croli/auth.json，避免平台切号时互相覆盖。
 */
export async function refreshCroliAccount(auth, options = {}) {
  const uid = accountFromAuth(auth)?.uid;
  if (!uid) return null;
  const running = refreshLocks.get(uid);
  if (running) return running;
  const task = withRefreshFileLock(uid, options, () =>
    refreshCroliAccountUnlocked(auth, options),
  );
  refreshLocks.set(uid, task);
  try {
    return await task;
  } finally {
    if (refreshLocks.get(uid) === task) refreshLocks.delete(uid);
  }
}

