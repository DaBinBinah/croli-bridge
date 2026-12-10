// Croli 桌面端是基于 Electron 的网页客户端；Clerk 与积分接口会看到
// 一个完整的浏览器 UA，而不是 `croli-bridge/<version>` 这种
// 第三方客户端标识。这里默认复刻 Croli 0.0.21 的 Electron UA，
// 并按平台切换系统段；同时允许用 CROLI_USER_AGENT 覆盖，方便
// Croli 升级后跟上。
const CROLI_VERSION = "0.0.21";
const CHROME_VERSION = "152.0.7977.54";
const ELECTRON_VERSION = "44.0.0";

function platformToken(platform = process.platform) {
  if (platform === "win32") return "Windows NT 10.0; Win64; x64";
  if (platform === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
  return "X11; Linux x86_64";
}

export function croliUserAgentFor(platform = process.platform) {
  return `Mozilla/5.0 (${platformToken(platform)}) AppleWebKit/537.36 (KHTML, like Gecko) Croli/${CROLI_VERSION} Chrome/${CHROME_VERSION} Electron/${ELECTRON_VERSION} Safari/537.36`;
}

export const CROLI_USER_AGENT = croliUserAgentFor();

export function croliUserAgent(env = process.env) {
  const override = String(env?.CROLI_USER_AGENT ?? "").trim();
  return override && !/[\u0000-\u001f\u007f]/.test(override)
    ? override
    : CROLI_USER_AGENT;
}
