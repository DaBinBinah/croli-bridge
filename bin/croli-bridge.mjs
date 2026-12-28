#!/usr/bin/env node
import readline from "node:readline/promises";

import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  createStandaloneRuntime,
  createStandaloneServer,
  login,
} from "../src/standalone.mjs";

const HELP = `croli-bridge — Croli 的 OpenAI 兼容本地代理

用法：
  croli-bridge login [--paste]   网页授权登录；--paste 用于远程服务器（粘贴回调地址）
  croli-bridge serve [选项]      启动代理（默认命令）
  croli-bridge status            查看登录状态与积分
  croli-bridge checkin           立即签到（serve 运行时会每天自动做；首次对话奖励在当天聊完一次后自动领）
  croli-bridge logout            删除本机保存的登录态

serve 选项：
  --port <n>       端口，默认 ${DEFAULT_PORT}（或 CROLI_BRIDGE_PORT）
  --host <addr>    监听地址，默认 ${DEFAULT_HOST}；非回环地址必须同时设置 API Key
  --api-key <key>  访问代理要带的 Key（或 CROLI_BRIDGE_API_KEY）

环境变量：
  CROLI_BRIDGE_HOME               登录态存放目录
  CROLI_BRIDGE_FREE_ONLY=0        允许在免费额度用完后扣积分余额（默认只用免费额度）
  CROLI_BRIDGE_ALLOWED_ORIGINS    允许的浏览器 Origin，逗号分隔（默认全部拒绝）
`;

function flag(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main() {
  const [command = "serve", ...args] = process.argv.slice(2);
  if (["-h", "--help", "help"].includes(command)) {
    process.stdout.write(HELP);
    return;
  }
  const runtime = await createStandaloneRuntime();

  if (command === "login") {
    const paste = args.includes("--paste");
    const auth = await login(runtime, {
      paste,
      onUrl(url, instructions) {
        console.log(`\n请在浏览器打开：\n\n${url}\n\n${instructions}\n`);
      },
      async readCode() {
        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        try {
          return await rl.question("粘贴回调地址： ");
        } finally {
          rl.close();
        }
      },
    });
    console.log(`登录成功：${auth.accountId ?? auth.uid}`);
    console.log(`登录态保存在 ${runtime.store.file}`);
    return;
  }

  if (command === "logout") {
    runtime.store.clear();
    console.log("已删除本机登录态。");
    return;
  }

  if (command === "status") {
    const auth = await runtime.getAuth();
    if (!auth) {
      console.log("未登录。运行 `croli-bridge login`。");
      process.exitCode = 1;
      return;
    }
    const usage = await runtime.hooks.auth.usage(async () => auth);
    console.log(`账号：${auth.accountId ?? auth.uid}`);
    if (usage.error) console.log(usage.error);
    for (const window of usage.windows ?? []) {
      console.log(
        window.balance !== undefined
          ? `${window.name}：${window.display ?? window.balance}`
          : `${window.name}：${window.amount} / ${window.limit} ${window.unit}`,
      );
    }
    return;
  }

  const checkin = async () => {
    const auth = await runtime.getAuth();
    if (!auth) return null;
    return runtime.hooks.auth.checkin(async () => auth);
  };

  if (command === "checkin") {
    const result = await checkin();
    if (!result) {
      console.log("未登录。运行 `croli-bridge login`。");
      process.exitCode = 1;
      return;
    }
    console.log(result.message || result.outcome);
    if (result.outcome === "failed") process.exitCode = 1;
    return;
  }

  if (command !== "serve") {
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }

  const env = process.env;
  const port = Number(flag(args, "--port") ?? env.CROLI_BRIDGE_PORT ?? DEFAULT_PORT);
  const host = flag(args, "--host") ?? env.CROLI_BRIDGE_HOST ?? DEFAULT_HOST;
  const apiKey = flag(args, "--api-key") ?? env.CROLI_BRIDGE_API_KEY ?? "";
  const allowedOrigins = String(env.CROLI_BRIDGE_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const server = createStandaloneServer(runtime, {
    host,
    port,
    apiKey,
    allowedOrigins,
  });
  server.listen(port, host, () => {
    console.log(`croli-bridge 已启动：http://${host}:${port}/v1`);
    if (!runtime.store.read()) {
      console.log("还没有登录，请先运行 `croli-bridge login`。");
    }
    // 每日自动签到：启动时一次，之后每 3 小时看一眼；当天领过了上游会直接说已领取。
    const autoCheckin = () =>
      checkin()
        .then((result) => {
          if (result?.outcome === "claimed") console.log(result.message);
        })
        .catch(() => {});
    if (env.CROLI_BRIDGE_AUTO_CHECKIN !== "0") {
      autoCheckin();
      setInterval(autoCheckin, 3 * 60 * 60 * 1000).unref();
    }
  });
}

main().catch((error) => {
  console.error(String(error?.message ?? error));
  process.exitCode = 1;
});
