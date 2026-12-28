import crypto from "node:crypto";

import { croliUserAgent } from "./ua.mjs";

export const CROLI_OPS_HOME_URL = "https://ds.croli.net/credits/v1/ops/home";
export const CROLI_OPS_CHECKIN_URL =
  "https://ds.croli.net/credits/v1/ops/checkin";
export const CROLI_OPS_EVENTS_URL =
  "https://ds.croli.net/credits/v1/ops/events";
export const CROLI_OPS_TASKS_URL =
  "https://ds.croli.net/credits/v1/ops/tasks";
export const CHECKIN_TASK_KEY = "daily-checkin";
export const FIRST_CHAT_TASK_KEY = "daily-first-chat";
export const FIRST_CHAT_EVENT_KEY = "agent_turn_completed";

const DONE_STATUSES = new Set([
  "claimed",
  "completed",
  "complete",
  "done",
  "received",
]);
const INACTIVE_STATUSES = new Set([
  "inactive",
  "ended",
  "expired",
  "disabled",
  "paused",
]);
const INELIGIBLE_STATUSES = new Set([
  "ineligible",
  "not_eligible",
  "not-eligible",
  "blocked",
]);
const CAPTCHA_STATUSES = new Set([
  "captcha",
  "challenge",
  "verification_required",
  "verification-required",
]);

function secret(value) {
  const text = String(value ?? "").trim();
  return text && text.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(text)
    ? text
    : "";
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function statusOf(value) {
  return String(value ?? "").trim().toLowerCase();
}

function unwrapData(payload) {
  return payload?.data && typeof payload.data === "object" && !Array.isArray(payload.data)
    ? payload.data
    : payload;
}

function errorMessage(payload) {
  if (!payload || typeof payload !== "object") return "";
  for (const key of ["message", "msg", "error", "hint"]) {
    const text = String(payload[key] ?? "").trim();
    if (text) return text.slice(0, 300);
  }
  return "";
}

export class CroliCheckinError extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(String(message ?? "").slice(0, 500));
    this.name = "CroliCheckinError";
    this.status = Number(status) || 0;
    this.code = String(code ?? "");
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function requestJson(
  url,
  {
    method = "GET",
    token,
    body,
    fetchImpl = globalThis.fetch,
    env,
    operation = "签到",
    timeoutMs = 15000,
    signal,
  } = {},
) {
  const accessToken = secret(token);
  if (!accessToken) {
    throw new CroliCheckinError(
      `Croli ${operation}需要账号的网页登录令牌`,
    );
  }
  if (typeof fetchImpl !== "function") {
    throw new CroliCheckinError("当前环境没有 fetch");
  }

  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: "application/json",
    "user-agent": croliUserAgent(env),
  };
  if (body !== undefined) headers["content-type"] = "application/json";

  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal =
    signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeout])
      : timeout;

  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: requestSignal,
    });
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new CroliCheckinError(`Croli ${operation}请求超时`);
    }
    throw new CroliCheckinError(
      `Croli ${operation}请求失败：${String(error?.message ?? error)}`,
    );
  }

  const payload = await readJson(response);
  const status = Number(response.status) || 0;
  const ok =
    response.ok === true || (status >= 200 && status < 300);
  if (!ok) {
    const code =
      payload && typeof payload === "object" ? String(payload.code ?? "") : "";
    const detail =
      status === 401 || status === 403
        ? "Croli 登录态已失效"
        : errorMessage(payload) || "请求失败";
    throw new CroliCheckinError(
      `Croli ${operation}接口 HTTP ${status || "?"}：${detail}`,
      { status, code },
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new CroliCheckinError(
      `Croli ${operation}接口没有返回有效 JSON`,
    );
  }
  return payload;
}

export async function fetchOpsHome(accessToken, options = {}) {
  return requestJson(CROLI_OPS_HOME_URL, {
    ...options,
    method: "GET",
    token: accessToken,
  });
}

export async function submitCheckin(accessToken, taskId, options = {}) {
  return requestJson(CROLI_OPS_CHECKIN_URL, {
    ...options,
    method: "POST",
    token: accessToken,
    body: { taskId },
  });
}

export function submitFirstChatEvent(accessToken, options = {}) {
  const eventId = secret(options.eventId) || crypto.randomUUID();
  const metadata =
    options.metadata &&
    typeof options.metadata === "object" &&
    !Array.isArray(options.metadata)
      ? options.metadata
      : { source: "task_center" };
  const { eventId: _eventId, metadata: _metadata, ...requestOptions } = options;
  return requestJson(CROLI_OPS_EVENTS_URL, {
    ...requestOptions,
    method: "POST",
    token: accessToken,
    operation: "每日首次对话",
    body: {
      eventKey: FIRST_CHAT_EVENT_KEY,
      eventId,
      metadata,
    },
  });
}

export async function claimOpsTask(
  accessToken,
  taskId,
  milestoneIndex,
  periodKey,
  options = {},
) {
  const id = String(taskId ?? "").trim();
  if (!id) {
    throw new CroliCheckinError("Croli 任务缺少 taskId");
  }
  const body = { milestoneIndex };
  const period = String(periodKey ?? "").trim();
  if (period) body.periodKey = period;
  return requestJson(`${CROLI_OPS_TASKS_URL}/${encodeURIComponent(id)}/claim`, {
    ...options,
    method: "POST",
    token: accessToken,
    operation: "每日首次对话",
    body,
  });
}

function findTask(home, taskKey) {
  const data = unwrapData(home);
  if (!data || data.enabled === false) return null;
  const programs = Array.isArray(data.programs) ? data.programs : [];
  for (const program of programs) {
    if (!program || typeof program !== "object") continue;
    const tasks = Array.isArray(program.tasks) ? program.tasks : [];
    for (const task of tasks) {
      if (
        task &&
        typeof task === "object" &&
        String(task.key ?? "").trim() === taskKey
      ) {
        return { task, program };
      }
    }
  }
  return null;
}

export function findCheckinTask(home) {
  return findTask(home, CHECKIN_TASK_KEY);
}

export function findFirstChatTask(home) {
  return findTask(home, FIRST_CHAT_TASK_KEY);
}

export function taskDone(task) {
  if (!task || typeof task !== "object") return false;
  if (DONE_STATUSES.has(statusOf(task.status))) return true;
  const milestones = Array.isArray(task.milestones) ? task.milestones : [];
  return milestones.some(
    (milestone) =>
      milestone &&
      typeof milestone === "object" &&
      DONE_STATUSES.has(statusOf(milestone.status)),
  );
}

export function taskClaimable(task) {
  if (!task || typeof task !== "object") return null;
  const milestones = Array.isArray(task.milestones) ? task.milestones : [];
  const milestone = milestones.find(
    (item) =>
      item &&
      typeof item === "object" &&
      statusOf(item.status) === "claimable",
  );
  if (milestone) {
    return {
      milestoneIndex: Number.isFinite(Number(milestone.index))
        ? Number(milestone.index)
        : 0,
      periodKey: String(task.periodKey ?? "").trim(),
    };
  }
  if (statusOf(task.status) !== "claimable") return null;
  return {
    milestoneIndex: 0,
    periodKey: String(task.periodKey ?? "").trim(),
  };
}

export function checkinState({ task, program } = {}) {
  if (!task) return "inactive";
  if (taskDone(task)) return "done";
  const programStatus = statusOf(program?.status);
  if (INACTIVE_STATUSES.has(programStatus)) return "inactive";
  const taskStatus = statusOf(task.status);
  if (CAPTCHA_STATUSES.has(taskStatus)) return "captcha";
  if (INELIGIBLE_STATUSES.has(taskStatus)) return "ineligible";
  if (INACTIVE_STATUSES.has(taskStatus)) return "inactive";
  return "ready";
}

function streakOf(task) {
  const current = Number(task?.streak?.current);
  return Number.isFinite(current) && current >= 0 ? current : undefined;
}

function withStreak(message, streak) {
  return streak ? `${message}；连续签到 ${streak} 天` : message;
}

function resultForState(state, task) {
  const streak = streakOf(task);
  if (state === "done") {
    return {
      outcome: "done",
      ...(streak !== undefined ? { streak } : {}),
      message: withStreak("今日已签到", streak),
    };
  }
  if (state === "ineligible") {
    return { outcome: "ineligible", message: "这个账号不能参加 Croli 每日签到" };
  }
  if (state === "captcha") {
    return {
      outcome: "captcha",
      message: "Croli 要求完成验证码，请在 Croli 客户端里手动签到",
    };
  }
  return { outcome: "inactive", message: "Croli 每日签到活动当前未开放" };
}

export async function checkinCroliAccount(accessToken, options = {}) {
  const home = await fetchOpsHome(accessToken, options);
  const found = findCheckinTask(home);
  if (!found) {
    return { outcome: "inactive", message: "Croli 当前没有每日签到活动" };
  }

  const { task, program } = found;
  const state = checkinState({ task, program });
  if (state !== "ready") return resultForState(state, task);

  const taskId = task?.id;
  if (taskId === undefined || taskId === null || String(taskId).trim() === "") {
    throw new CroliCheckinError("Croli 每日签到任务缺少 taskId");
  }

  const streakBefore = streakOf(task);
  let response;
  try {
    response = await submitCheckin(accessToken, taskId, options);
  } catch (error) {
    if (error?.status === 409) {
      const after = await fetchOpsHome(accessToken, options).catch(() => null);
      const afterFound = after ? findCheckinTask(after) : null;
      if (afterFound && taskDone(afterFound.task)) {
        return resultForState("done", afterFound.task);
      }
    }
    throw error;
  }

  const payload = unwrapData(response);
  const already = payload?.alreadyCheckedIn === true;
  const awarded =
    numberOrNull(payload?.creditsAwarded) ??
    numberOrNull(payload?.credits_awarded) ??
    0;
  const responseStreak = streakOf(payload);

  let afterFound = null;
  try {
    const after = await fetchOpsHome(accessToken, options);
    afterFound = findCheckinTask(after);
  } catch {
    // 回读只用于确认状态和连续天数；POST 已经成功时不让它把签到判成失败。
  }

  const afterTask = afterFound?.task;
  const streak = streakOf(afterTask) ?? responseStreak ?? streakBefore;
  if (already) {
    return {
      outcome: "done",
      ...(streak !== undefined ? { streak } : {}),
      message: withStreak("今日已签到", streak),
    };
  }
  if (awarded > 0) {
    return {
      outcome: "claimed",
      credit: awarded,
      ...(streak !== undefined ? { streak } : {}),
      message: withStreak(`签到成功，+${awarded} 积分`, streak),
    };
  }
  if (afterTask && taskDone(afterTask)) {
    return {
      outcome: "claimed",
      ...(streak !== undefined ? { streak } : {}),
      message: withStreak("签到成功", streak),
    };
  }
  return {
    outcome: "failed",
    message: "Croli 签到接口返回成功，但服务端任务状态还没有变成已签到；稍后会再试。",
  };
}

function resultForFirstChatState(state) {
  if (state === "done") {
    return { outcome: "done", message: "今日首次对话奖励已领取" };
  }
  if (state === "ineligible") {
    return {
      outcome: "ineligible",
      message: "这个账号不能参加 Croli 每日首次对话奖励",
    };
  }
  if (state === "captcha") {
    return {
      outcome: "captcha",
      message: "Croli 要求完成验证码，请在 Croli 客户端里打开一次对话",
    };
  }
  return {
    outcome: "inactive",
    message: "Croli 每日首次对话活动当前未开放",
  };
}

function firstChatCredit(payload) {
  return (
    numberOrNull(payload?.autoGrantedCredits) ??
    numberOrNull(payload?.auto_granted_credits) ??
    numberOrNull(payload?.creditsAwarded) ??
    numberOrNull(payload?.credits_awarded) ??
    0
  );
}

async function claimFirstChat(accessToken, task, options) {
  const claimable = taskClaimable(task);
  if (!claimable) return 0;
  const response = await claimOpsTask(
    accessToken,
    task?.id,
    claimable.milestoneIndex,
    claimable.periodKey,
    options,
  );
  return firstChatCredit(unwrapData(response));
}

export async function firstChatCroliAccount(accessToken, options = {}) {
  const fetchHome = () =>
    fetchOpsHome(accessToken, {
      ...options,
      operation: "每日首次对话",
    });
  const home = await fetchHome();
  const found = findFirstChatTask(home);
  if (!found) {
    return { outcome: "inactive", message: "Croli 当前没有每日首次对话活动" };
  }

  const { task, program } = found;
  const state = checkinState({ task, program });
  if (state !== "ready") return resultForFirstChatState(state);

  let credit = 0;
  if (taskClaimable(task)) {
    try {
      credit += await claimFirstChat(accessToken, task, options);
    } catch (error) {
      if (error?.status !== 409) throw error;
    }
  } else if (options.chatted !== true) {
    return {
      outcome: "waiting",
      message: "今天还没有通过插件聊过天；随便聊一句，聊完会自动领取每日首次对话奖励",
    };
  } else {
    let response;
    try {
      response = await submitFirstChatEvent(accessToken, options);
    } catch (error) {
      if (error?.status === 409) {
        const after = await fetchHome().catch(() => null);
        const afterFound = after ? findFirstChatTask(after) : null;
        if (afterFound && taskDone(afterFound.task)) {
          return { outcome: "done", message: "今日首次对话奖励已领取" };
        }
      }
      throw error;
    }
    const payload = unwrapData(response);
    credit += firstChatCredit(payload);
    if (payload?.pendingVerification === true) {
      return {
        outcome: "pending",
        message: "Croli 正在验证首次对话奖励，稍后会自动到账。",
      };
    }
  }

  let afterFound = null;
  try {
    const after = await fetchHome();
    afterFound = findFirstChatTask(after);
  } catch {
    // 回读只用于确认状态；事件已经成功时不让它把领取判成失败。
  }

  const afterTask = afterFound?.task;
  if (afterTask && taskClaimable(afterTask)) {
    try {
      credit += await claimFirstChat(accessToken, afterTask, options);
    } catch (error) {
      if (error?.status !== 409) throw error;
    }
  }

  if (afterTask && taskDone(afterTask)) {
    return {
      outcome: "claimed",
      ...(credit > 0 ? { credit } : {}),
      message:
        credit > 0
          ? `每日首次对话奖励已领取，+${credit} 积分`
          : "今日首次对话奖励已领取",
    };
  }
  if (credit > 0) {
    return {
      outcome: "claimed",
      credit,
      message: `每日首次对话奖励已领取，+${credit} 积分`,
    };
  }
  return {
    outcome: "failed",
    message:
      "Croli 已接受首次对话事件，但服务端任务状态还没有变成已领取；稍后会再试。",
  };
}
