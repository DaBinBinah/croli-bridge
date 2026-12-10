import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { isLoopbackURL } from "./connection.mjs";

const DESKTOP_API_CACHE_MS = 30_000;
let cachedApis = { until: 0, value: [] };

function commandValue(line, name) {
  const match = new RegExp(
    `--${name}=(?:"([^"]+)"|'([^']+)'|(\\S+))`,
  ).exec(String(line ?? ""));
  return String(match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
}

export function parseDesktopApiText(text) {
  const out = [];
  const seen = new Set();
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.includes("--croli-server-url=")) continue;
    const baseURL = commandValue(line, "croli-server-url").replace(/\/$/, "");
    const token = commandValue(line, "croli-server-token");
    if (!isLoopbackURL(baseURL) || !token || token.length < 8) continue;
    const key = `${baseURL}\n${token}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ baseURL, token });
  }
  return out;
}

function linuxCommandLines(procDir) {
  const lines = [];
  let pids = [];
  try {
    pids = fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name));
  } catch {
    return lines;
  }
  for (const pid of pids) {
    try {
      const data = fs
        .readFileSync(path.join(procDir, pid, "cmdline"))
        .toString("utf8")
        .replace(/\0/g, " ");
      if (data.includes("--croli-server-url=")) lines.push(data);
    } catch {
      // The process exited or is not readable.
    }
  }
  return lines;
}

function windowsCommandText(options) {
  try {
    const exec = options.exec ?? execFileSync;
    return exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine",
      ],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5_000,
      },
    );
  } catch {
    return "";
  }
}

export function readDesktopApis(options = {}) {
  if (Array.isArray(options.desktopApis)) {
    return options.desktopApis.filter(
      (item) =>
        item &&
        isLoopbackURL(item.baseURL) &&
        typeof item.token === "string" &&
        item.token.length >= 8,
    );
  }

  const platform = options.platform ?? process.platform;
  const now = Number(options.now) > 0 ? Number(options.now) : Date.now();
  if (cachedApis.until > now) return cachedApis.value;

  let out = [];
  try {
    const exec = options.exec ?? execFileSync;
    if (platform === "darwin") {
      const text = exec("ps", ["-axo", "command="], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5_000,
      });
      out = parseDesktopApiText(text);
    } else if (platform === "linux") {
      out = parseDesktopApiText(
        linuxCommandLines(options.procDir ?? "/proc").join("\n"),
      );
    } else if (platform === "win32") {
      out = parseDesktopApiText(windowsCommandText(options));
    }
  } catch {
    out = [];
  }

  cachedApis = { until: now + DESKTOP_API_CACHE_MS, value: out };
  return out;
}

function desktopHeaders(api) {
  return {
    authorization: `Bearer ${api.token}`,
    accept: "application/json",
    "content-type": "application/json",
  };
}

async function desktopPost(api, pathname, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;
  try {
    const response = await fetchImpl(`${api.baseURL}${pathname}`, {
      method: "POST",
      headers: desktopHeaders(api),
      body: "{}",
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

export function normalizeDesktopCredits(data) {
  const balance = Number(data?.balance);
  if (!Number.isFinite(balance)) return null;

  const rawTrial =
    data?.trial && typeof data.trial === "object" ? data.trial : null;
  const dailyLimit = Number(
    rawTrial?.dailyLimitCredits ?? rawTrial?.dailyLimit,
  );
  const used = Number(rawTrial?.usedCredits ?? rawTrial?.used);
  const remaining = Number(
    rawTrial?.remainingCredits ?? rawTrial?.remaining,
  );
  const trial =
    rawTrial?.active === true &&
    Number.isFinite(dailyLimit) &&
    dailyLimit > 0
      ? {
          active: true,
          dailyLimit,
          used: Number.isFinite(used) ? used : Math.max(0, dailyLimit - remaining),
          remaining: Number.isFinite(remaining)
            ? remaining
            : Math.max(0, dailyLimit - used),
          nextResetAt: rawTrial.nextResetAt,
          endsAt: rawTrial.endsAt,
        }
      : null;
  return { balance, trial };
}

export async function fetchDesktopCreditsForUid(uid, options = {}) {
  const id = String(uid ?? "").trim();
  if (!id) return null;
  const apis = readDesktopApis(options);

  for (const api of apis) {
    const status = await desktopPost(api, "/api/desktop_auth_status", options);
    const statusUid = String(
      status?.account?.sub ??
        status?.account?.userId ??
        status?.account?.user_id ??
        "",
    ).trim();
    if (!status?.configured || statusUid !== id) continue;

    const credits = normalizeDesktopCredits(
      await desktopPost(api, "/api/credits_get_balance", options),
    );
    if (credits) return credits;
  }
  return null;
}

export const _internal = {
  DESKTOP_API_CACHE_MS,
  resetDesktopApiCache() {
    cachedApis = { until: 0, value: [] };
  },
};
