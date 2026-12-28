import {
  accountAuthSuccess,
  authSuccess,
  connectionFromAuth,
  parseConnection,
} from "./connection.mjs";
import {
  accountFromAuth,
  croliAccountLabel,
  fetchCredits,
  refreshCroliAccount,
  resolveCroliAccount,
  tokenFingerprint,
} from "./account.mjs";
import {
  probeConnection,
  readProcessCandidates,
  resolveConnection,
} from "./discovery.mjs";
import { ACCOUNT_BANNED_MESSAGE, isAccountBanned } from "./ban.mjs";
import {
  CLOUD_BASE,
  clearCloudConnection,
  cloudFetch,
  createCloudConnection,
  CroliCloudError,
} from "./cloud.mjs";
import { fetchDesktopCreditsForUid } from "./desktop.mjs";
import {
  checkinCroliAccount,
  firstChatCroliAccount,
} from "./checkin.mjs";
import { dayKey, onConversationDone } from "./conversation.mjs";
import { startCroliOAuth } from "./oauth.mjs";
import { openIsolatedOAuthBrowser } from "./browser.mjs";

const PROVIDER = "croli-bridge";
const PROVIDER_NAME = "Croli Bridge";
const DEFAULT_BASE = "http://127.0.0.1:18616/v1";
const SDK = "@ai-sdk/openai-compatible";
const NO_LOCAL_ROUTE =
  "这个 Croli 账号没有可用的网页登录令牌，无法建立聊天路由。请用“登录 Croli 账号（网页授权）”重新授权这个账号；积分仍可查询。";

// 上下文取自 Croli 官方客户端 0.0.22 内置的模型表，与 models.dev 一致；
// GPT 系列另有输入上限（总窗口里要给输出留位置）。
const GPT_WINDOW = { context: 1_050_000, input: 922_000 };
const KNOWN_MODELS = [
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", ...GPT_WINDOW },
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", context: 1_000_000 },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", ...GPT_WINDOW },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", context: 1_000_000 },
  { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", context: 1_048_576 },
  // 下面几个不一定在线，只在 Croli 的目录里出现时才显示。
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", context: 1_000_000, live: true },
  { id: "gpt-6-luna", name: "GPT-6 Luna", ...GPT_WINDOW, live: true },
  // Croli 的网关对带图请求回 502，只能用文字。
  { id: "gemini-4-argon", name: "Gemini 4 Argon", context: 1_048_576, image: false, live: true },
  { id: "grok-4.6", name: "Grok 4.6", context: 500_000, live: true },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", ...GPT_WINDOW, live: true, unstable: true },
];
const KNOWN = new Map(KNOWN_MODELS.map((model) => [model.id, model]));
const MODEL_ORDER = new Map(KNOWN_MODELS.map(({ id }, index) => [id, index]));
const MAX_OUTPUT = 64000;

// Magpie 的约定：列表带上这两个标记，表示“这次没取到”，它会沿用上次的列表。
const FELL_BACK = Symbol.for("magpie.fellBack");
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy");

function modelInfo(id, baseURL = DEFAULT_BASE, listedContext = 0) {
  const known = KNOWN.get(id);
  const context = listedContext || known?.context || 0;
  // 不认识的模型不替它声明窗口和图片能力，留空后 Magpie 会去查自己的模型库。
  const image = known ? known.image !== false : undefined;
  return {
    id,
    name: known?.name ?? id,
    api: { id, url: baseURL, npm: SDK },
    status: "active",
    limit: {
      context,
      ...(known?.input && context > known.input ? { input: known.input } : {}),
      output: MAX_OUTPUT,
    },
    modalities: { input: image ? ["text", "image"] : ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment: image !== false,
      input: {
        text: true,
        ...(image === undefined
          ? {}
          : { image, audio: false, video: false, pdf: false }),
      },
      output: { text: true },
    },
    variants: {},
  };
}

function staticModels(baseURL = DEFAULT_BASE) {
  return Object.fromEntries(
    KNOWN_MODELS.filter((model) => !model.live).map(({ id }) => [
      id,
      modelInfo(id, baseURL),
    ]),
  );
}

function fallbackModels(baseURL, why) {
  const models = staticModels(baseURL);
  models[FELL_BACK] = true;
  models[FELL_BACK_WHY] = String(why).slice(0, 300);
  return models;
}

function isoTime(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return undefined;
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function creditWindows(credits) {
  const windows = [];
  const trial = credits?.trial;
  if (
    trial &&
    Number.isFinite(trial.used) &&
    Number.isFinite(trial.dailyLimit) &&
    trial.dailyLimit > 0
  ) {
    windows.push({
      name: "今日免费额度",
      used: Math.round((trial.used / trial.dailyLimit) * 10000) / 100,
      amount: trial.used,
      limit: trial.dailyLimit,
      unit: "积分",
      ...(isoTime(trial.nextResetAt)
        ? { resetsAt: isoTime(trial.nextResetAt) }
        : {}),
    });
  }
  if (Number.isFinite(credits?.balance)) {
    windows.push({
      name: "积分余额",
      balance: credits.balance,
      unit: "积分",
      display: `${credits.balance} 积分`,
      aside: true,
    });
  }
  return windows;
}

function shouldShowModel(id, option) {
  return option("show_unstable_models", false) || !KNOWN.get(id)?.unstable;
}

function supportsOpenAIChat(row) {
  const endpoints = row?.supported_endpoint_types;
  return !Array.isArray(endpoints) || endpoints.includes("openai");
}

function oauthErrorText(error) {
  const message = String(error?.message ?? error ?? "").trim();
  return (message || "Croli 网页授权失败").slice(0, 500);
}

function modelRank(id) {
  if (KNOWN.get(id)?.unstable) return 1000;
  return MODEL_ORDER.get(id) ?? 500;
}

function liveModels(rows, option, baseURL = DEFAULT_BASE) {
  const ranked = rows
    .map((row, index) => ({
      row,
      index,
      id: typeof row === "string" ? row : row?.id,
    }))
    .filter(
      ({ id, row }) =>
        id && shouldShowModel(id, option) && supportsOpenAIChat(row),
    )
    .sort((a, b) => modelRank(a.id) - modelRank(b.id) || a.index - b.index);

  if (ranked.length === 0) {
    return fallbackModels(baseURL, "Croli 没有返回可用的模型");
  }
  return Object.fromEntries(
    ranked.map(({ row, id }) => [
      id,
      modelInfo(
        id,
        baseURL,
        Number(row?.context_length ?? row?.context_window ?? row?.limit?.context) || 0,
      ),
    ]),
  );
}

const RETRY_AFTER_DEFAULT_MS = 10_000;
const RETRY_AFTER_MAX_MS = 5 * 60_000;

// Retry-After 可以是秒数，也可以是一个 HTTP 日期。
export function retryAfterMs(header, at = Date.now()) {
  const raw = String(header ?? "").trim();
  if (!raw) return RETRY_AFTER_DEFAULT_MS;
  let wait = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - at;
  if (!Number.isFinite(wait) || wait <= 0) wait = RETRY_AFTER_DEFAULT_MS;
  return Math.min(wait, RETRY_AFTER_MAX_MS);
}

export const createCroliProviderHooks = async (ctx = {}, options = {}) => {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const option = (key, fallback) => {
    try {
      const value = ctx?.magpie?.option?.(PROVIDER, key);
      return typeof value === "boolean" ? value : fallback;
    } catch {
      return fallback;
    }
  };

  let cachedConnection = null;
  let cachedConnectionUid = "";
  let cacheUntil = 0;
  let pendingManualConnection = null;
  const creditCache = new Map();
  const checkinInFlight = new Map();
  const firstChatInFlight = new Map();
  const freeQuotaInFlight = new Map();
  const cardActions = ctx?.magpie?.cardActions === true;
  const autoFirstChat = () => option("auto_first_chat", true);
  const freeTrialOnly = () => option("free_trial_only", true);
  const autoCheckin = () => option("auto_checkin", true);
  const autoDailyNext = new Map();
  const AUTO_DAILY_OK_MS = 3 * 60 * 60 * 1000;
  const AUTO_DAILY_RETRY_MS = 30 * 60 * 1000;
  const AUTO_DAILY_TICK_MS = options.autoDailyTickMs ?? 30 * 60 * 1000;
  const autoDailyAuths = new Map();
  const firstChatNext = new Map();
  const lastChatDay = new Map();
  const rateLimitedUntil = new Map();
  const recentStarts = new Map();
  const lastGoodUsage = new Map();
  const THROTTLE_WINDOW_MS = 60_000;
  const THROTTLE_MAX = options.throttleMax ?? 20;
  const THROTTLE_MAX_WAIT_MS = 2 * 60_000;
  const sleep =
    options.sleep ??
    ((ms, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener?.(
          "abort",
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      }));
  let autoDailyTimer = null;
  const now = options.now ?? Date.now;

  const discoveryOptions = (auth, extraConnections = []) => ({
    auth,
    extraConnections,
    fetchImpl,
    env: options.env,
    magpieConfigDir: options.magpieConfigDir,
    croliDataDir: options.croliDataDir,
    defaultBaseURL: DEFAULT_BASE,
  });

  const accountOptions = () => ({
    fetchImpl,
    env: options.env,
    croliDataDir: options.croliDataDir,
    magpieConfigDir: options.magpieConfigDir,
  });

  const desktopOptions = () => ({
    fetchImpl,
    desktopApis: options.desktopApis,
    exec: options.exec,
    platform: options.platform,
    procDir: options.procDir,
    timeoutMs: 5000,
  });

  const cloudOptions = () => ({
    request: options.cloudRequest,
    apiRequest: options.apiRequest,
    env: options.env,
    platform: options.platform,
    execFile: options.execFile ?? options.exec,
    deviceKey: options.deviceKey,
    skipKeychain: !option("reuse_desktop_key", true),
    magpieConfigDir: options.magpieConfigDir,
  });

  const checkinOptions = (signal) => ({
    fetchImpl,
    env: options.env,
    timeoutMs: 15000,
    ...(signal ? { signal } : {}),
  });

  // getAuth() 给插件的是副本，直接改 auth.refresh 不会写回 plugin-auth.json。
  // Clerk 的 refresh_token 是一次性的：如果在 usage/action 里自己续期后只改内存，
  // 下一次还会拿旧 token 去换，最终变成 invalid_grant。这里用 Magpie 的
  // client.auth.set 真正落盘；落盘失败时 refreshCroliAccount 仍会把新会话写到
  // 按 uid 隔离的恢复文件，下一次进程仍能继续续期。
  const persistRefreshedAuth = async (auth, account) => {
    if (!auth || typeof auth !== "object" || !account) return false;
    const next = {
      ...auth,
      type: auth.type || "oauth",
      ...(account.refreshToken ? { refresh: account.refreshToken } : {}),
      ...(account.expiresAt > 0 ? { expires: account.expiresAt } : {}),
      ...(account.accountId ? { accountId: account.accountId } : {}),
      ...(account.uid ? { uid: account.uid } : {}),
      metadata: {
        ...(auth.metadata ?? {}),
        ...(account.metadata ?? {}),
      },
    };
    Object.assign(auth, next);
    const client = ctx?.client;
    if (!client?.auth?.set) return false;
    try {
      await client.auth.set({ path: { id: PROVIDER }, body: next });
      return true;
    } catch {
      return false;
    }
  };

  const upstreamError = (status, type, code, message) =>
    new Response(JSON.stringify({ error: { message, type, code } }), {
      status,
      headers: { "content-type": "application/json" },
    });

  // 把 Croli 两种常见的故障翻译成用户看得懂的话；其他响应原样交回。
  const explainUpstream = async (response) => {
    const status = response?.status;
    if (status !== 401 && status !== 403 && status !== 530) return response;
    let body = "";
    try {
      body = await response.text();
    } catch {
      body = "";
    }
    if (status === 530 || /error code:\s*1033/i.test(body)) {
      return upstreamError(
        503,
        "api_error",
        "CROLI_UPSTREAM_DOWN",
        "Croli Bridge: Croli 的服务器暂时连不上（HTTP 530）。这是 Croli 那边的故障，不是账号或插件的问题，请过几分钟再试。",
      );
    }
    // 封禁一律回 403：401 会让 Magpie 以为只是登录过期，催用户白白重新登录。
    if (isAccountBanned(status, body)) {
      return upstreamError(
        403,
        "authentication_error",
        "CROLI_ACCOUNT_BANNED",
        `Croli Bridge: ${ACCOUNT_BANNED_MESSAGE}`,
      );
    }
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(body, {
      status,
      statusText: response.statusText,
      headers,
    });
  };

  const freeQuotaError = (message) => {
    const error = new Error(
      `只使用每日免费额度的保护已拦截本次请求：${message}。` +
        "如果确实要使用积分余额，请在 Magpie 的插件选项里关闭“只使用每日免费额度”。",
    );
    error.code = "CROLI_FREE_QUOTA_EXHAUSTED";
    error.status = 429;
    return error;
  };

  const readCreditsForAuth = async (auth) => {
    let account = accountFromAuth(auth);
    if (!account?.accessToken) {
      const error = new Error(
        "这个账号没有保存 Croli 网页登录令牌，无法查询免费额度",
      );
      error.code = "CROLI_NO_ACCOUNT_TOKEN";
      throw error;
    }

    const signedOut = (cause) => {
      const webSignIn = account.metadata?.authSource === "oauth";
      const error = new Error(
        webSignIn
          ? "该账号的网页授权已失效，积分暂时查不到；聊天仍可使用。请重新用“登录 Croli 账号（网页授权）”授权。"
          : "该账号已退出 Croli 登录，积分暂时查不到；聊天仍可使用。在 Croli 切回该账号后会自动恢复。",
      );
      error.signedOut = true;
      error.cause = cause;
      return error;
    };

    const read = () => fetchCredits(account.accessToken, { fetchImpl });
    const readDesktop = async () => {
      try {
        return await fetchDesktopCreditsForUid(
          account.uid,
          desktopOptions(),
        );
      } catch {
        return null;
      }
    };

    try {
      return { account, credits: await read() };
    } catch (error) {
      const status = Number(error?.status);
      if (status !== 401 && status !== 403) throw error;

      // 官方桌面端正在登录同一个 uid 时，直接让它代查额度。这样即使
      // OAuth refresh token 被 Croli 轮换或吊销，当前桌面账号仍能继续用。
      const desktopCredits = await readDesktop();
      if (desktopCredits) {
        return { account, credits: desktopCredits };
      }

      // 账号退出登录后 Croli 会吊销 refresh token，续期只会再拿到一次 401。
      if (!account.refreshToken) throw signedOut(error);
      let refreshed;
      try {
        refreshed = await refreshCroliAccount(auth, accountOptions());
      } catch (refreshError) {
        const refreshStatus = Number(refreshError?.status);
        if (
          refreshStatus === 400 ||
          refreshStatus === 401 ||
          refreshStatus === 403
        ) {
          const desktopFallback = await readDesktop();
          if (desktopFallback) {
            return { account, credits: desktopFallback };
          }
          throw signedOut(refreshError);
        }
        throw error;
      }
      if (!refreshed?.accessToken) throw signedOut(error);
      account = refreshed;
      await persistRefreshedAuth(auth, refreshed);
      try {
        return { account, credits: await read() };
      } catch (again) {
        if (again?.status === 401 || again?.status === 403) {
          throw signedOut(again);
        }
        throw again;
      }
    }
  };

  // Croli 说“太快了”之后，在它给的等待时间内不再把这个账号的请求发出去。
  const cooldownUid = (auth) => accountFromAuth(auth)?.uid || "unknown";
  const ensureNotCoolingDown = (auth) => {
    const until = rateLimitedUntil.get(cooldownUid(auth)) ?? 0;
    const left = until - now();
    if (left <= 0) return;
    const seconds = Math.ceil(left / 1000);
    const error = new Error(
      `Croli Bridge: Croli 刚刚限流了这个账号，请 ${seconds} 秒后再试`,
    );
    error.code = "CROLI_RATE_LIMITED";
    error.status = 429;
    error.retryAfter = seconds;
    throw error;
  };
  const noteRateLimit = async (auth, response) => {
    if (response?.status !== 429) return explainUpstream(response);
    const wait = retryAfterMs(response.headers?.get?.("retry-after"), now());
    rateLimitedUntil.set(cooldownUid(auth), now() + wait);
    return response;
  };

  // 主动限速：一个账号一分钟内最多发 THROTTLE_MAX 个聊天请求，多出来的排队等。
  // 短时间内密集请求是 Croli 封号的已知诱因，所以宁可慢一点。
  const throttle = async (auth, signal) => {
    if (!option("request_throttle", true)) return;
    const uid = cooldownUid(auth);
    const starts = recentStarts.get(uid) ?? [];
    recentStarts.set(uid, starts);
    const at = now();
    while (starts.length && starts[0] <= at - THROTTLE_WINDOW_MS) starts.shift();
    const start =
      starts.length >= THROTTLE_MAX
        ? starts[starts.length - THROTTLE_MAX] + THROTTLE_WINDOW_MS
        : at;
    const wait = start - at;
    if (wait > THROTTLE_MAX_WAIT_MS) {
      const seconds = Math.ceil(wait / 1000);
      const error = new Error(
        `Croli Bridge: 这个账号的请求太密集，为避免被 Croli 封号已暂停发送，请 ${seconds} 秒后再试。可以在插件选项里关闭“请求限速”。`,
      );
      error.code = "CROLI_RATE_LIMITED";
      error.status = 429;
      error.retryAfter = seconds;
      throw error;
    }
    starts.push(start);
    if (wait > 0) await sleep(wait, signal);
  };

  const isChatRequest = (input) => {
    try {
      const address = String(input instanceof Request ? input.url : input);
      return /\/chat\/completions(?:\?|$)/.test(address);
    } catch {
      return false;
    }
  };

  // 流式请求默认不带用量；加上 include_usage 后 Magpie 才能统计 token。
  const withStreamUsage = (input, init) => {
    if (!option("stream_usage", true)) return init;
    if (typeof init?.body !== "string") return init;
    if (!isChatRequest(input)) return init;
    try {
      const payload = JSON.parse(init.body);
      if (payload?.stream !== true) return init;
      if (payload.stream_options?.include_usage !== undefined) return init;
      payload.stream_options = {
        ...(payload.stream_options ?? {}),
        include_usage: true,
      };
      return { ...init, body: JSON.stringify(payload) };
    } catch {
      return init;
    }
  };

  const ensureFreeQuota = async (auth) => {
    if (!freeTrialOnly()) return;
    const account = accountFromAuth(auth);
    if (!account?.accessToken) {
      throw freeQuotaError(
        "这个账号没有保存 Croli 网页登录令牌，无法确认免费额度",
      );
    }

    const uid = account.uid || "unknown";
    const running = freeQuotaInFlight.get(uid);
    if (running) return running;

    const task = (async () => {
      try {
        const loaded = await readCreditsForAuth(auth);
        const trial = loaded.credits?.trial;
        const remaining = Number(trial?.remaining);
        if (!trial || !Number.isFinite(remaining) || remaining <= 0) {
          throw freeQuotaError(
            "该账号今天没有可用的免费额度，或免费额度已经用完",
          );
        }
      } catch (error) {
        if (error?.code === "CROLI_FREE_QUOTA_EXHAUSTED") throw error;
        const wrapped = freeQuotaError(
          `无法确认该账号的免费额度：${String(error?.message ?? error)}`,
        );
        wrapped.cause = error;
        throw wrapped;
      } finally {
        if (freeQuotaInFlight.get(uid) === task) {
          freeQuotaInFlight.delete(uid);
        }
      }
    })();

    freeQuotaInFlight.set(uid, task);
    return task;
  };

  const runRewardForAuth = async ({
    auth,
    inFlight,
    action,
    failureLabel,
    run,
  }) => {
    let account = accountFromAuth(auth);
    if (!account?.accessToken) {
      return {
        outcome: "failed",
        message:
          `这个账号没有保存 Croli 网页登录令牌，无法${action}；请用“登录 Croli 账号（网页授权）”重新授权。`,
      };
    }

    const uid = account.uid || "unknown";
    const running = inFlight.get(uid);
    if (running) return running;

    const task = (async () => {
      try {
        const attempt = () => run(account);
        try {
          return await attempt();
        } catch (error) {
          if (error?.status !== 401 && error?.status !== 403) throw error;
          if (!account.refreshToken) {
            return {
              outcome: "failed",
              message:
                `该账号已退出 Croli 登录，无法${action}；在 Croli 切回该账号后会自动恢复。`,
            };
          }

          let refreshed;
          try {
            refreshed = await refreshCroliAccount(auth, accountOptions());
          } catch {
            return {
              outcome: "failed",
              message:
                `Croli 登录态已失效，请重新做一次网页授权后再${action}。`,
            };
          }
          if (!refreshed?.accessToken) {
            return {
              outcome: "failed",
              message:
                `Croli 登录态已失效，请重新做一次网页授权后再${action}。`,
            };
          }
          account = refreshed;
          await persistRefreshedAuth(auth, refreshed);
          return await attempt();
        }
      } catch (error) {
        return {
          outcome: "failed",
          message:
            `${failureLabel}：${String(error?.message ?? error)}`.slice(0, 500),
        };
      } finally {
        creditCache.delete(uid);
      }
    })();

    inFlight.set(uid, task);
    void task.finally(() => {
      if (inFlight.get(uid) === task) inFlight.delete(uid);
    });
    return task;
  };

  const checkinForAuth = (auth, signal) =>
    runRewardForAuth({
      auth,
      inFlight: checkinInFlight,
      action: "签到",
      failureLabel: "签到失败",
      run: (account) =>
        checkinCroliAccount(account.accessToken, checkinOptions(signal)),
    });

  const firstChatForAuth = (auth, signal) =>
    runRewardForAuth({
      auth,
      inFlight: firstChatInFlight,
      action: "领取每日首次对话奖励",
      failureLabel: "每日首次对话奖励失败",
      run: (account) =>
        firstChatCroliAccount(account.accessToken, {
          ...checkinOptions(signal),
          chatted: chattedToday(account.uid || "unknown"),
        }),
    });

  // 首聊奖励只在今天真的聊完过一次之后才去领：没聊过就上报“完成了一次对话”
  // 是谎报，也可能连累账号。
  const chattedToday = (uid) => lastChatDay.get(uid) === dayKey(now());

  const claimFirstChat = (auth, uid) => {
    if (!autoFirstChat()) return;
    const at = now();
    const next = firstChatNext.get(uid);
    if (next?.day === dayKey(at) && at < next.at) return;
    firstChatNext.set(uid, { day: dayKey(at), at: at + AUTO_DAILY_RETRY_MS });
    void firstChatForAuth(auth)
      .then((result) => {
        if (result?.outcome === "failed") return;
        firstChatNext.set(uid, { day: dayKey(at), at: at + AUTO_DAILY_OK_MS });
      })
      .catch(() => {});
  };

  const watchConversation = (auth, input, response) => {
    const account = accountFromAuth(auth);
    if (!account?.accessToken || !isChatRequest(input)) return response;
    const uid = account.uid || "unknown";
    return onConversationDone(response, () => {
      lastChatDay.set(uid, dayKey(now()));
      claimFirstChat(auth, uid);
    });
  };

  // Magpie 自己的每日签到开关默认是关的，所以插件自己签：
  // Magpie 一启动就会带着登录态来问模型列表，从那时起记住账号，
  // 之后每半小时看一眼；已签过只会得到“今日已签”。不等结果，不影响聊天。
  const autoDaily = (auth) => {
    if (!autoCheckin()) return;
    const account = accountFromAuth(auth);
    if (!account?.accessToken) return;
    const uid = account.uid || "unknown";
    autoDailyAuths.set(uid, auth);
    if (!autoDailyTimer && AUTO_DAILY_TICK_MS > 0) {
      autoDailyTimer = setInterval(() => {
        for (const known of autoDailyAuths.values()) autoDaily(known);
      }, AUTO_DAILY_TICK_MS);
      autoDailyTimer.unref?.();
    }
    const at = now();
    if (at < (autoDailyNext.get(uid) ?? 0)) return;
    autoDailyNext.set(uid, at + AUTO_DAILY_RETRY_MS);
    void checkinForAuth(auth)
      .then((result) => {
        if (result?.outcome !== "failed") {
          autoDailyNext.set(uid, at + AUTO_DAILY_OK_MS);
        } else if (autoDailyAuths.get(uid) === auth) {
          // 失败的登录态不留着反复用；Magpie 下次带着它来时会重新记住。
          autoDailyAuths.delete(uid);
        }
      })
      .catch(() => {});
  };

  const finishRequest = async (auth, input, response) =>
    watchConversation(auth, input, await noteRateLimit(auth, response));

  const cloudForAuth = async (auth, extra = {}) => {
    const account = accountFromAuth(auth);
    if (!account?.accessToken) {
      throw new CroliCloudError(
        "这个账号没有 Croli 网页登录令牌，无法使用云端聊天；请先做一次网页授权。",
        { code: "CROLI_NO_TOKEN" },
      );
    }
    return createCloudConnection(account, {
      ...cloudOptions(),
      ...extra,
    });
  };

  const cloudFetchOptions = (auth) => ({
    request: options.cloudRequest,
    fallbackFetch: fetchImpl,
    env: options.env,
    onAuthFailure: () => clearCloudConnection(accountFromAuth(auth)),
  });

  const currentProcessCandidates = () =>
    Array.isArray(options.processCandidates)
      ? options.processCandidates
      : readProcessCandidates({
          platform: options.platform,
          exec: options.exec,
        });

  const authUid = (auth) =>
    String(auth?.uid ?? auth?.metadata?.croliUserId ?? "").trim();

  const rememberConnection = (connection, uid = "") => {
    cachedConnection = connection;
    cachedConnectionUid = uid;
    cacheUntil = Date.now() + 15000;
  };

  const connectionForAuth = async (auth) => {
    const fromAuth = connectionFromAuth(auth, DEFAULT_BASE);
    const uid = authUid(auth);
    // 一旦账户里保存了 Croli userId，就只允许使用这个账户自己的本地路由。
    // 不能在该路由失效时回退到全局发现：全局发现拿到的是当前登录账号的路由，
    // 会把旧账号的请求发到新账号上。
    const accountBound = Boolean(auth?.metadata?.croliUserId);
    if (
      cachedConnection &&
      Date.now() < cacheUntil &&
      uid &&
      uid === cachedConnectionUid
    ) {
      return cachedConnection;
    }

    if (accountBound) {
      if (!fromAuth) return null;
      const live = await probeConnection(fromAuth, {
        fetchImpl,
        timeoutMs: 2500,
      });
      if (live) {
        rememberConnection(live, uid);
        return live;
      }
      if (cachedConnectionUid === uid) {
        cachedConnection = null;
        cachedConnectionUid = "";
        cacheUntil = 0;
      }
      return null;
    }

    const resolved = await resolveConnection(
      discoveryOptions(auth, fromAuth ? [fromAuth] : []),
    );
    if (resolved) {
      rememberConnection(resolved, uid);
      return resolved;
    }

    if (fromAuth) {
      rememberConnection(fromAuth, uid);
      cacheUntil = Date.now() + 5000;
      return fromAuth;
    }
    return null;
  };

  const accountForConnection = async (connection, manual = false) => {
    if (!connection) return null;
    if (manual) {
      const current = currentProcessCandidates();
      const matches = current.some(
        (candidate) =>
          candidate.baseURL === connection.baseURL &&
          candidate.apiKey === connection.apiKey,
      );
      return matches ? resolveCroliAccount(accountOptions()) : null;
    }
    if (!/^(?:process:|env:|croli-log:|croli-db:)/.test(connection.source ?? "")) {
      return null;
    }
    return resolveCroliAccount(accountOptions());
  };

  const currentLiveConnection = async (extraConnections = []) => {
    for (const candidate of currentProcessCandidates()) {
      const live = await probeConnection(candidate, {
        fetchImpl,
        timeoutMs: 6000,
      });
      if (live) return live;
    }
    return resolveConnection(discoveryOptions(null, extraConnections));
  };

  const autoImport = async () => {
    const connection = await currentLiveConnection(
      pendingManualConnection ? [pendingManualConnection] : [],
    );
    if (!connection) {
      return {
        type: "failed",
        error:
          "没有找到可用的 Croli 本地路由。请保持 Croli 运行，或使用“手动导入本地地址和 Key”。",
      };
    }
    const account = await accountForConnection(connection);
    rememberConnection(connection, account?.uid ?? "");
    return authSuccess(connection, {}, account ?? {});
  };

  /**
   * 网页授权拿到的账号 JWT 与“本机路由 Key”是两套凭据。桌面端当前
   * 登录的 uid 与刚授权的账号一致时，优先复用本机路由；否则像 Croli
   * 桌面端登录一样，立刻为这个账号注册/验证插件设备路由。
   *
   * 注意：这里只做“建立并验证”，不把云端 csk 写进 auth.access。
   * loader 看到没有本机 baseURL 时会走 cloudFetch，继续给每个请求签名；
   * 如果把 csk 当成普通本地 Key 存下来，后续请求会绕过设备签名。
   */
  const connectionForOAuthAccount = async (account) => {
    let desktop = null;
    try {
      desktop = await resolveCroliAccount(accountOptions());
    } catch {
      desktop = null;
    }
    if (desktop?.uid === account.uid) {
      const local = await currentLiveConnection();
      if (local) return local;
    }
    await cloudForAuth(account).catch(() => null);
    return null;
  };

  const webOAuthAuthorize = async ({ isolated = false, paste = false } = {}) => {
    const flow = await startCroliOAuth({
      fetchImpl,
      timeoutMs: options.oauthTimeoutMs,
    });
    const browser = isolated
      ? openIsolatedOAuthBrowser(flow.url, {
          magpieConfigDir: options.magpieConfigDir,
          env: options.env,
          platform: options.platform,
          spawn: options.spawn,
        })
      : { opened: false };
    return {
      url: flow.url,
      instructions: paste
        ? "在任意电脑的浏览器里打开上面的链接，登录 Croli 账号并点 Allow。浏览器随后会跳到一个打不开的 127.0.0.1 页面，这是正常的：把地址栏里的完整地址复制回来粘贴即可。适合 Magpie 跑在远程服务器或没有桌面的 Linux 上。"
        : isolated
        ? browser.opened
          ? "已打开一个隔离的 Chrome 窗口。请在这个窗口里登录要添加的 Croli 账号并点 Allow；它使用独立的浏览器会话，不会顶掉已有账号。完成后会自动回到 Magpie。"
          : "没能自动打开隔离浏览器。请把下面链接复制到无痕/隐私窗口，登录要添加的 Croli 账号并点 Allow；不要用已经登录其他 Croli 账号的普通窗口，否则会顶掉那个账号。"
        : "浏览器会打开 Croli 登录页。登录要添加的账号并点 Allow，完成后会自动回到 Magpie。已经登录了其他 Croli 账号时，请改用“登录另一个 Croli 账号（隔离窗口）”。",
      method: paste ? "code" : "auto",
      opened: paste ? false : browser.opened,
      async callback(code, context = {}) {
        try {
          if (paste) {
            try {
              flow.submit(code);
            } catch (error) {
              flow.close();
              throw error;
            }
          }
          const result = await flow.complete({
            signal: context?.signal,
          });
          const label =
            result.email ||
            result.name ||
            croliAccountLabel(result.uid);
          const account = {
            uid: result.uid,
            accountId: label,
            accessToken: result.accessToken,
            refreshToken: result.refreshToken,
            expiresAt: result.expiresAt,
            metadata: {
              croliUserId: result.uid,
              croliAccessToken: result.accessToken,
              ...(result.expiresAt
                ? {
                    croliExpiresAt: new Date(result.expiresAt).toISOString(),
                  }
                : {}),
              ...(result.email ? { email: result.email } : {}),
              ...(result.name ? { accountName: result.name } : {}),
              accountLabel: label,
              authSource: "oauth",
            },
          };
          const connection = await connectionForOAuthAccount(account);
          if (connection) rememberConnection(connection, account.uid);
          return accountAuthSuccess(account, { connection });
        } catch (error) {
          return { type: "failed", error: oauthErrorText(error) };
        }
      },
    };
  };

  return {
    config(cfg) {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: DEFAULT_BASE,
        models: staticModels(),
      };
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 4,
      options: [
        {
          key: "show_unstable_models",
          label: "显示不稳定模型",
          description: "显示 gpt-5.6-luna 等在 Croli 上游可能返回 500 的模型。",
          default: false,
          placement: "top",
        },
        {
          key: "auto_checkin",
          label: "自动每日签到",
          description:
            "只要 Magpie 开着，插件每天自己在后台签到（+100 积分），不用聊天，也不需要打开 Magpie 的每日签到开关。",
          default: true,
          placement: "top",
        },
        {
          key: "auto_first_chat",
          label: "自动领取每日首次对话",
          description:
            "当天通过插件真正聊完一次后，自动领取 200 积分；没聊过不会上报。",
          default: true,
          placement: "top",
        },
        {
          key: "request_throttle",
          label: "请求限速",
          description:
            "每个账号每分钟最多发 20 个聊天请求，多出来的自动排队。短时间内请求过密可能被 Croli 封号，建议保持开启。",
          default: true,
          placement: "top",
        },
        {
          key: "stream_usage",
          label: "回传 Token 用量",
          description:
            "流式对话附带 include_usage，让 Magpie 能统计每次对话用了多少 token；不改动消息、工具和提示词。",
          default: true,
          placement: "top",
        },
        {
          key: "reuse_desktop_key",
          label: "复用 Croli 客户端的设备钥匙（macOS）",
          description:
            "装了 Croli 客户端的 Mac 上，读取钥匙串里 croli 这一个条目来复用已注册的设备，不多占设备名额（每个账号限 3 台）；系统会弹窗要求授权。关闭后不再读取钥匙串，插件改为自己注册一台设备。",
          default: true,
          placement: "top",
        },
        {
          key: "free_trial_only",
          label: "只使用每日免费额度",
          description:
            "每次聊天前检查当前账号的今日免费额度；额度为 0、账号没有免费额度或查询失败时直接拒绝，不消耗积分余额。",
          default: true,
          placement: "top",
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "自动发现本机 Croli",
          async authorize() {
            return {
              url: "https://www.croli.net/",
              instructions:
                "请先启动并登录 Croli。Magpie 会读取本机登录态来区分账号并查询积分；令牌只发往 Croli 官方账户接口。",
              method: "auto",
              opened: true,
              callback: autoImport,
            };
          },
        },
        {
          type: "oauth",
          label: "登录 Croli 账号（网页授权）",
          authorize: () => webOAuthAuthorize({ isolated: false }),
        },
        {
          type: "oauth",
          label: "登录另一个 Croli 账号（隔离窗口）",
          authorize: () => webOAuthAuthorize({ isolated: true }),
        },
        {
          type: "oauth",
          label: "粘贴回调地址登录（远程服务器 / 无桌面）",
          authorize: () => webOAuthAuthorize({ paste: true }),
        },
        {
          type: "oauth",
          label: "手动导入本地地址和 Key",
          get prompts() {
            if (pendingManualConnection) return [];
            return [
              {
                type: "text",
                key: "connection",
                message: "粘贴本地接口地址和 API Key",
                placeholder: "http://127.0.0.1:18616/r/.../v1 | <API Key>",
                description: "支持“地址 | Key”、两行文本，或 JSON。只允许本机回环地址。",
              },
            ];
          },
          async ask(inputs = {}) {
            if (!inputs.connection) {
              return {
                type: "text",
                key: "connection",
                message: "粘贴本地接口地址和 API Key",
                placeholder: "http://127.0.0.1:18616/r/.../v1 | <API Key>",
                description: "支持“地址 | Key”、两行文本，或 JSON。只允许本机回环地址。",
              };
            }
            try {
              pendingManualConnection = parseConnection(inputs.connection);
              return null;
            } catch (error) {
              return {
                type: "text",
                key: "connection",
                message: String(error?.message ?? error),
                placeholder: "http://127.0.0.1:18616/r/.../v1 | <API Key>",
              };
            }
          },
          async authorize() {
            if (!pendingManualConnection) {
              throw new Error("没有收到本地连接信息");
            }
            const connection = pendingManualConnection;
            return {
              url: connection.baseURL,
              instructions: "正在验证 Croli 本地接口。",
              method: "auto",
              opened: true,
              async callback() {
                const live = await probeConnection(connection, {
                  fetchImpl,
                  timeoutMs: 6000,
                });
                if (!live) {
                  return {
                    type: "failed",
                    error: "本地接口验证失败，请检查 Croli、地址和 Key 是否仍然有效。",
                  };
                }
                const account = await accountForConnection(live, true);
                rememberConnection(live, account?.uid ?? "");
                return authSuccess(live, {}, account ?? {});
              },
            };
          },
        },
      ],
      refreshLead: 6 * 60 * 60 * 1000,
      async refresh(auth) {
        const connection = await connectionForAuth(auth);
        let account = accountFromAuth(auth);
        if (account?.accessToken) {
          try {
            const refreshed = await refreshCroliAccount(auth, accountOptions());
            if (refreshed) account = refreshed;
          } catch (error) {
            const stillValid =
              account.expiresAt > 0 &&
              account.expiresAt > Date.now() + 60_000;
            if (!stillValid) throw error;
          }
        }
        if (!connection && !account) return undefined;
        const accountBound = Boolean(auth?.metadata?.croliUserId);
        const metadata = {
          ...(auth?.metadata ?? {}),
          ...(account?.metadata ?? {}),
          ...(connection
            ? { baseURL: connection.baseURL, source: connection.source }
            : {}),
        };
        if (!connection && accountBound) {
          delete metadata.baseURL;
          delete metadata.baseUrl;
          delete metadata.source;
        }
        const expiresAt =
          account?.expiresAt > 0
            ? account.expiresAt
            : Date.now() + 365 * 24 * 60 * 60 * 1000;
        return {
          ...(connection
            ? { access: connection.apiKey }
            : accountBound
              ? { access: "" }
              : {}),
          refresh: account?.refreshToken || auth?.refresh || "",
          expires: expiresAt,
          ...(account?.accountId ? { accountId: account.accountId } : {}),
          ...(account?.uid ? { uid: account.uid } : {}),
          metadata,
        };
      },
      async loader(getAuth) {
        const auth = await getAuth();
        const connection = await connectionForAuth(auth);
        if (connection) {
          return {
            baseURL: connection.baseURL,
            apiKey: connection.apiKey,
            async fetch(input, init) {
              ensureNotCoolingDown(auth);
              await throttle(auth, init?.signal);
              init = withStreamUsage(input, init);
              await ensureFreeQuota(auth);
              autoDaily(auth);
              try {
                const response = await fetchImpl(input, init);
                if (response.status === 401 || response.status === 403) {
                  cachedConnection = null;
                  cacheUntil = 0;
                  try {
                    const cloud = await cloudForAuth(auth);
                    return finishRequest(
                      auth,
                      input,
                      await cloudFetch(
                        input,
                        init,
                        cloud,
                        cloudFetchOptions(auth),
                      ),
                    );
                  } catch {
                    return explainUpstream(response);
                  }
                }
                return finishRequest(auth, input, response);
              } catch (error) {
                cachedConnection = null;
                cachedConnectionUid = "";
                cacheUntil = 0;
                try {
                  const cloud = await cloudForAuth(auth);
                  return finishRequest(
                    auth,
                    input,
                    await cloudFetch(
                      input,
                      init,
                      cloud,
                      cloudFetchOptions(auth),
                    ),
                  );
                } catch (cloudError) {
                  if (
                    cloudError?.status === 401 ||
                    cloudError?.status === 403
                  ) {
                    throw cloudError;
                  }
                  const routeError = new Error(
                    `Croli 本地路由连接失败（${String(error?.message ?? error)}），云端路由也不可用：${String(cloudError?.message ?? cloudError)}`,
                  );
                  routeError.code =
                    cloudError?.code ?? "CROLI_ROUTE_UNAVAILABLE";
                  routeError.cause = error;
                  throw routeError;
                }
              }
            },
          };
        }

        const account = accountFromAuth(auth);
        if (!account?.accessToken) {
          const error = new Error(NO_LOCAL_ROUTE);
          error.code = "CROLI_NO_LOCAL_ROUTE";
          throw error;
        }

        const cloud = await cloudForAuth(auth);
        return {
          baseURL: cloud.baseURL,
          apiKey: cloud.apiKey,
          async fetch(input, init) {
            ensureNotCoolingDown(auth);
            await throttle(auth, init?.signal);
            init = withStreamUsage(input, init);
            await ensureFreeQuota(auth);
            autoDaily(auth);
            let current = cloud;
            try {
              current = await cloudForAuth(auth);
            } catch {
              // 连接缓存失效时继续用 loader 创建时的连接；真正失败会在请求里报出来。
            }
            return finishRequest(
              auth,
              input,
              await cloudFetch(input, init, current, cloudFetchOptions(auth)),
            );
          },
        };
      },
      async usage(getAuth) {
        const auth = await getAuth();
        autoDaily(auth);
        let account = accountFromAuth(auth);
        if (!account?.accessToken) {
          return {
            plan: "Croli",
            windows: [],
            error:
              "没有保存 Croli 账户登录态，无法查询积分；聊天仍可使用。请用“自动发现本机 Croli”重新导入。",
          };
        }

        const key = account.uid;
        const fingerprint = tokenFingerprint(account.accessToken);
        const cached = creditCache.get(key);
        if (
          cached &&
          cached.fingerprint === fingerprint &&
          cached.until > now()
        ) {
          return cached.value;
        }

        try {
          const loaded = await readCreditsForAuth(auth);
          account = loaded.account;
          const credits = loaded.credits;
          const value = {
            plan: "Croli",
            balance: `${credits.balance} 积分`,
            windows: creditWindows(credits),
            ...(cardActions
              ? {
                  actions: [
                    { id: "checkin", label: "立即签到" },
                    { id: "first-chat", label: "领首次对话" },
                  ],
                }
              : {}),
          };
          creditCache.set(key, {
            fingerprint,
            until: now() + 60_000,
            value,
          });
          lastGoodUsage.set(key, value);
          return value;
        } catch (error) {
          if (error?.signedOut) {
            lastGoodUsage.delete(key);
            // 已退出的账号每分钟最多问一次，切回该账号后一分钟内自动恢复。
            const value = {
              plan: "Croli",
              windows: [],
              error: String(error.message),
            };
            creditCache.set(key, {
              fingerprint,
              until: now() + 60_000,
              value,
            });
            return value;
          }
          // 失败只记 5 秒：够挡住连续刷新，又不耽误用户点重试。
          // 之前读到过就继续显示旧值，接口抖一下卡片不至于变成一条报错。
          const value = lastGoodUsage.get(key) ?? {
            plan: "Croli",
            windows: [],
            error: `积分查询失败：${String(error?.message ?? error)}；聊天仍可使用。`,
          };
          creditCache.set(key, {
            fingerprint,
            until: now() + 5_000,
            value,
          });
          return value;
        }
      },
      async checkin(getAuth) {
        const auth = await getAuth();
        return checkinForAuth(auth);
      },
      async action(getAuth, _provider, { id, signal } = {}) {
        if (id !== "checkin" && id !== "first-chat") {
          throw new Error(`未知的 Croli 操作：${id}`);
        }
        const auth = await getAuth();
        const result =
          id === "first-chat"
            ? await firstChatForAuth(auth, signal)
            : await checkinForAuth(auth, signal);
        if (result.outcome === "failed") {
          throw new Error(
            result.message || (id === "first-chat" ? "领取失败" : "签到失败"),
          );
        }
        return {
          message: result.message || (id === "first-chat" ? "领取完成" : "签到完成"),
        };
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        if (!auth) return staticModels();
        autoDaily(auth);
        const connection = await connectionForAuth(auth);
        if (connection) {
          try {
            const live = await probeConnection(connection, {
              fetchImpl,
              timeoutMs: 6000,
            });
            if (live) {
              return liveModels(live.models, option, connection.baseURL);
            }
          } catch {
            // 本机路由可能已经随 Croli 换号失效；继续尝试账号自己的云端签名路由。
          }
        }

        try {
          const cloud = await cloudForAuth(auth);
          return liveModels(cloud.models ?? [], option, cloud.baseURL);
        } catch (error) {
          // 不能交回空列表：Magpie 会当真，把已选的模型全部撤掉。
          return fallbackModels(
            accountFromAuth(auth)?.accessToken ? CLOUD_BASE : DEFAULT_BASE,
            error?.message ?? error,
          );
        }
      },
    },

    "chat.headers": async () => {},
  };
};

export const _internal = {
  DEFAULT_BASE,
  PROVIDER,
  creditWindows,
  liveModels,
  staticModels,
};
