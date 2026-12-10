import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

function configRoot(options = {}) {
  if (options.magpieConfigDir) return options.magpieConfigDir;
  const env = options.env ?? process.env;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, ".config", "magpie");
}

export function isolatedProfileDir(options = {}) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  const suffix = crypto.randomBytes(4).toString("hex");
  return path.join(
    configRoot(options),
    "croli-oauth-profiles",
    `${stamp}-${suffix}`,
  );
}

function chromeCandidates(platform, env) {
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  if (platform === "win32") {
    return [
      env.PROGRAMFILES &&
        path.join(env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
      env["PROGRAMFILES(X86)"] &&
        path.join(
          env["PROGRAMFILES(X86)"],
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        ),
      env.LOCALAPPDATA &&
        path.join(
          env.LOCALAPPDATA,
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        ),
    ].filter(Boolean);
  }
  return [];
}

function firstExisting(files, exists = fs.existsSync) {
  for (const file of files) {
    try {
      if (exists(file)) return file;
    } catch {
      // 继续找下一个。
    }
  }
  return "";
}

/**
 * 在独立的 Chrome profile 中打开 Croli 授权页。
 *
 * 同一浏览器里的 Clerk 会话只能有一个当前账号；第二个账号若复用默认窗口，
 * 会把第一个账号的 OAuth 会话顶掉。独立 profile 让每个账号各有一套 cookie，
 * 之后 Croli 桌面端切号也不会影响另一个账号的网页授权。
 */
export function openIsolatedOAuthBrowser(url, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const spawnImpl = options.spawn ?? spawn;
  const exists = options.exists ?? fs.existsSync;
  const profile = isolatedProfileDir(options);

  let executable = firstExisting(chromeCandidates(platform, env), exists);
  if (!executable && platform !== "darwin" && platform !== "win32") {
    executable = "google-chrome";
  }
  if (!executable) {
    return { opened: false, profile, reason: "chrome-not-found" };
  }

  try {
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const child = spawnImpl(
      executable,
      [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-search-engine-choice-screen",
        "--new-window",
        url,
      ],
      {
        detached: true,
        stdio: "ignore",
        env,
      },
    );
    child.on?.("error", () => {});
    child.unref?.();
    return { opened: true, profile };
  } catch {
    return { opened: false, profile, reason: "spawn-failed" };
  }
}
