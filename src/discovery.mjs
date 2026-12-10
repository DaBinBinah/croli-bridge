import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  connectionFromAuth,
  isLoopbackURL,
  makeConnection,
} from "./connection.mjs";

const LOOPBACK_ROUTE = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/r\/[A-Za-z0-9_-]+\/v1/gi;
const KEY_NEAR_ROUTE =
  /(?:openai_api_key|croli_free_codex_key|croli_free_device_key|api[_-]?key|bearer)[^A-Za-z0-9._-]{0,24}([A-Za-z0-9._-]{16,256})/i;

// Croli 0.0.19 启动 Agent 时会把本机免费设备代理写进子进程环境：
//   ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/r/<route>
//   ANTHROPIC_AUTH_TOKEN=<64 位本机代理 token>
// 这个地址只在进程环境里出现，不会写进 Croli 的 auth.json、日志或 SQLite。
const PROCESS_ENV_PAIRS = Object.freeze([
  ["ANTHROPIC_BASE_URL", ["ANTHROPIC_AUTH_TOKEN", "CROLI_CLAUDE_PROVIDER_API_KEY"]],
  ["OPENAI_BASE_URL", ["OPENAI_API_KEY", "CROLI_FREE_CODEX_KEY"]],
  ["CROLI_FREE_RESOURCE_ENDPOINT", ["CROLI_FREE_CODEX_KEY", "OPENAI_API_KEY"]],
  ["CROLI_FREE_DEVICE_ENDPOINT", ["CROLI_FREE_DEVICE_KEY", "OPENAI_API_KEY"]],
  ["CROLI_LOCAL_BASE_URL", ["CROLI_LOCAL_API_KEY"]],
]);

function safeReadJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function candidate(baseURL, apiKey, source) {
  try {
    return makeConnection(baseURL, apiKey, source);
  } catch {
    return null;
  }
}

function processEnvValue(line, key) {
  const match = new RegExp(`(?:^|\\s)${key}=([^\\s]*)`).exec(line);
  return match?.[1] ?? "";
}

/**
 * Croli 0.0.19 的免费设备代理有两种客户端形态：
 *   Anthropic: http://127.0.0.1:<port>/r/<route>
 *   OpenAI:    http://127.0.0.1:<port>/r/<route>/v1
 *
 * Magpie 这个插件走 OpenAI 兼容接口，所以统一补成 /v1；只接受回环地址，
 * 避免把代理 token 发到远程主机。
 */
export function normalizeProxyBaseURL(value) {
  const text = String(value ?? "").trim();
  if (!isLoopbackURL(text)) return "";

  let url;
  try {
    url = new URL(text);
  } catch {
    return "";
  }

  const match = /^\/r\/([A-Za-z0-9_-]{4,})(?:\/v1)?\/?$/.exec(url.pathname);
  if (!match) return "";

  url.pathname = `/r/${match[1]}/v1`;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

/**
 * 从 `ps eww` 或 /proc/<pid>/environ 的文本里读 Croli Agent 的本地代理。
 * 每行是一个进程的完整环境；只有同时拿到回环地址和 token 才算候选。
 */
export function parseProcessEnvText(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.includes("/r/")) continue;

    for (const [baseKey, keyKeys] of PROCESS_ENV_PAIRS) {
      const baseURL = normalizeProxyBaseURL(processEnvValue(line, baseKey));
      if (!baseURL) continue;

      const apiKey = keyKeys
        .map((key) => processEnvValue(line, key))
        .find((value) => value.length >= 8);
      if (!apiKey) continue;

      const item = candidate(baseURL, apiKey, `process:${baseKey}`);
      if (item) out.push(item);
    }
  }
  return dedupeCandidates(out);
}

export function dedupeCandidates(candidates) {
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    if (!item?.baseURL || !item?.apiKey) continue;
    const key = `${item.baseURL}\n${item.apiKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function readProviderCandidates(configDir) {
  if (!configDir) return [];
  const data = safeReadJSON(path.join(configDir, "providers.json"));
  if (!Array.isArray(data?.providers)) return [];

  const out = [];
  for (const provider of data.providers) {
    if (!provider || provider.off === true) continue;
    const baseURL = provider.chat ?? provider.responses ?? provider.api;
    if (!baseURL) continue;
    const key =
      provider.key ||
      provider.apiKey ||
      provider.keys?.find((item) => item && item.off !== true)?.key;
    const item = candidate(baseURL, key, `magpie:${provider.id ?? provider.name ?? "provider"}`);
    if (item) out.push(item);
  }
  return out;
}

export function readEnvironmentCandidates(env = process.env) {
  const pairs = [
    ["OPENAI_BASE_URL", "OPENAI_API_KEY"],
    ["OPENAI_BASE_URL", "CROLI_FREE_CODEX_KEY"],
    ["CROLI_FREE_RESOURCE_ENDPOINT", "OPENAI_API_KEY"],
    ["CROLI_FREE_RESOURCE_ENDPOINT", "CROLI_FREE_CODEX_KEY"],
    ["CROLI_FREE_DEVICE_ENDPOINT", "CROLI_FREE_DEVICE_KEY"],
    ["CROLI_FREE_DEVICE_ENDPOINT", "OPENAI_API_KEY"],
    ["CROLI_LOCAL_BASE_URL", "CROLI_LOCAL_API_KEY"],
  ];

  const out = [];
  const seenBase = new Set();
  for (const [baseName, keyName] of pairs) {
    const item = candidate(env[baseName], env[keyName], `env:${baseName}`);
    if (item && !seenBase.has(item.baseURL)) {
      seenBase.add(item.baseURL);
      out.push(item);
    }
  }
  return out;
}

/**
 * 读取本机正在运行的 Croli Agent 进程环境。
 *
 * macOS 用 `ps eww -ax` 看完整环境；Linux 读 /proc/<pid>/environ。
 * 插件跑在 Magpie 的进程里，看不到 Croli 子进程的 process.env，所以必须
 * 从系统进程表取。读不到（权限/进程已退出）就返回空，不影响其他来源。
 */
export function readProcessCandidates(options = {}) {
  const platform = options.platform ?? process.platform;

  if (platform === "darwin") {
    try {
      const exec = options.exec ?? execFileSync;
      const text = exec("ps", ["eww", "-ax"], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5_000,
      });
      return parseProcessEnvText(text);
    } catch {
      return [];
    }
  }

  if (platform === "linux") {
    const procDir = options.procDir ?? "/proc";
    let pids;
    try {
      pids = fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name));
    } catch {
      return [];
    }

    const out = [];
    for (const pid of pids) {
      try {
        const env = fs.readFileSync(path.join(procDir, pid, "environ"), "utf8").replace(/\0/g, "\n");
        out.push(...parseProcessEnvText(env));
      } catch {
        // 进程刚好退出，或没有权限读取；跳过。
      }
    }
    return dedupeCandidates(out);
  }

  return [];
}

export function readLogCandidates(dataDir) {
  if (!dataDir) return [];
  const logDir = path.join(dataDir, "logs");
  let files = [];
  try {
    files = fs
      .readdirSync(logDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const file = path.join(logDir, entry.name);
        return { file, mtime: fs.statSync(file).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 8);
  } catch {
    return [];
  }

  const out = [];
  for (const { file } of files) {
    let text = "";
    try {
      const stat = fs.statSync(file);
      const start = Math.max(0, stat.size - 4 * 1024 * 1024);
      const fd = fs.openSync(file, "r");
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      fs.closeSync(fd);
      text = buffer.toString("utf8");
    } catch {
      continue;
    }

    for (const match of text.matchAll(LOOPBACK_ROUTE)) {
      const at = match.index ?? 0;
      const context = text.slice(Math.max(0, at - 1600), Math.min(text.length, at + match[0].length + 1600));
      const keyMatch = KEY_NEAR_ROUTE.exec(context);
      const item = candidate(match[0], keyMatch?.[1], `croli-log:${path.basename(file)}`);
      if (item) out.push(item);
    }
  }
  return out;
}

export async function readCroliDatabaseCandidates(dataDir) {
  if (!dataDir) return [];
  const databasePath = path.join(dataDir, "croli.db");
  if (!fs.existsSync(databasePath)) return [];

  let Database;
  try {
    ({ Database } = await import("bun:sqlite"));
  } catch {
    return [];
  }

  let db;
  try {
    db = new Database(databasePath, { readonly: true });
    const out = [];

    for (const row of db.query("select api_url, api_key from model_provider").all()) {
      const item = candidate(row.api_url, row.api_key, "croli-db:model_provider");
      if (item) out.push(item);
    }

    for (const row of db.query("select env_json from agent_setting where env_json is not null").all()) {
      let env;
      try {
        env = JSON.parse(row.env_json);
      } catch {
        continue;
      }
      const baseURL =
        env.OPENAI_BASE_URL ??
        env.CROLI_FREE_RESOURCE_ENDPOINT ??
        env.CROLI_FREE_DEVICE_ENDPOINT ??
        env.ANTHROPIC_BASE_URL;
      const apiKey =
        env.OPENAI_API_KEY ??
        env.CROLI_FREE_CODEX_KEY ??
        env.CROLI_FREE_DEVICE_KEY ??
        env.ANTHROPIC_AUTH_TOKEN;
      const item = candidate(baseURL, apiKey, "croli-db:agent_setting");
      if (item) out.push(item);
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      void 0;
    }
  }
}

function defaultMagpieDirs(options) {
  return [
    options.magpieConfigDir,
    process.env.MAGPIE_CONFIG_DIR,
    path.join(os.homedir(), ".config", "magpie"),
  ].filter(Boolean);
}

function defaultCroliDirs(options) {
  const dirs = [options.croliDataDir, process.env.CROLI_DATA_DIR];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "Croli"));
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, "app.croli"));
  dirs.push(path.join(os.homedir(), ".config", "Croli"));
  if (process.platform === "darwin") {
    dirs.push(path.join(os.homedir(), "Library", "Application Support", "Croli"));
  }
  return [...new Set(dirs.filter(Boolean))];
}

export async function discoverCandidates(options = {}) {
  const out = [];
  for (const dir of defaultMagpieDirs(options)) {
    out.push(...readProviderCandidates(dir));
  }
  out.push(...readEnvironmentCandidates(options.env ?? process.env));
  out.push(...readProcessCandidates(options));

  for (const dir of defaultCroliDirs(options)) {
    if (!fs.existsSync(dir)) continue;
    out.push(...readLogCandidates(dir));
    out.push(...(await readCroliDatabaseCandidates(dir)));
  }

  if (options.auth) {
    const fromAuth = connectionFromAuth(options.auth, options.defaultBaseURL);
    if (fromAuth) out.unshift(fromAuth);
  }
  if (options.extraConnections) out.unshift(...options.extraConnections);
  return dedupeCandidates(out);
}

export async function probeConnection(connection, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function" || !isLoopbackURL(connection.baseURL)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4000);
  try {
    const response = await fetchImpl(`${connection.baseURL}/models`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${connection.apiKey}`,
        accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const data = await response.json();
    const models = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : Array.isArray(data)
          ? data
          : [];
    return { ...connection, models };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveConnection(options = {}) {
  const candidates = await discoverCandidates(options);
  for (const connection of candidates) {
    const live = await probeConnection(connection, options);
    if (live) return live;
  }
  return null;
}
