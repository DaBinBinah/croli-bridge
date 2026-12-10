# croli-bridge

把 [Croli](https://croli.net/cn/) 接进 [Magpie](https://usemagpie.ai) 的 provider 插件，另带一个 OpenAI 兼容的本地代理，给 Cherry Studio 等其他客户端用。

不需要安装 Croli 桌面客户端：网页登录后，插件自己注册一把设备钥匙并给每个请求签名。macOS、Windows、Linux 都能用。

> 非官方社区项目，与 Croli 无关联。它走的是 Croli 客户端的私有协议，账号存在被限制的风险，请自行判断。

## 功能

- 网页授权登录（OAuth PKCE），令牌自动续期并写回 Magpie
- 远程服务器 / 无桌面环境可用“粘贴回调地址”登录
- 每个账号一把独立的 P-256 设备钥匙；本机装了 Croli 桌面端时优先复用它的钥匙和本地路由
- 多账号互不串用路由、令牌和余额
- 默认只用每日免费额度，用完直接返回 429，不扣积分余额
- 积分余额、每日签到、每日首次对话奖励
- 模型列表从 Croli 实时拉取，流式（SSE）和非流式都支持
- 独立本地代理：`/v1/models`、`/v1/chat/completions`

## 在 Magpie 里用

```bash
magpie plugin add croli-bridge
# 或直接装仓库代码
magpie plugin add github:DaBinBinah/croli-bridge
```

然后在 Magpie 的供应商里找到 **Croli Bridge**，选一种登录方式：

| 登录方式 | 什么时候用 |
|---|---|
| 登录 Croli 账号（网页授权） | 一般情况 |
| 登录另一个 Croli 账号（隔离窗口） | 浏览器里已经登着别的 Croli 账号，要再加一个 |
| 粘贴回调地址登录 | Magpie 跑在远程服务器、Docker 或没有桌面的 Linux 上 |
| 自动发现本机 Croli | 本机 Croli 桌面端已登录，直接用它的本地路由 |
| 手动导入本地地址和 Key | 自动发现找不到时 |

粘贴回调登录的步骤：在任意电脑的浏览器打开登录链接并点 Allow，浏览器会跳到一个打不开的 `http://127.0.0.1:<端口>/callback?code=...` 页面，把地址栏完整地址粘贴回来即可。

命令行登录：

```bash
magpie plugin login croli-bridge
```

### 插件选项

| 选项 | 默认 | 作用 |
|---|---|---|
| `free_trial_only` | 开 | 只用每日免费额度；额度为 0 或查不到时拒绝请求，不扣积分 |
| `auto_first_chat` | 开 | 签到后自动领取每日首次对话奖励 |
| `show_unstable_models` | 关 | 显示上游可能返回 500 的模型 |

## 独立本地代理（不用 Magpie）

需要 Node 22.19+ 或 24+。

```bash
npx croli-bridge login          # 本机有浏览器
npx croli-bridge login --paste  # 远程服务器：粘贴回调地址
npx croli-bridge serve          # http://127.0.0.1:18620/v1
npx croli-bridge status         # 账号、今日免费额度、积分余额
npx croli-bridge logout
```

在客户端里把 Base URL 填成 `http://127.0.0.1:18620/v1`，API Key 随便填（没设 `--api-key` 时不校验）。

```bash
curl http://127.0.0.1:18620/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-6.1-sol","stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

| 设置 | 说明 |
|---|---|
| `--port` / `CROLI_BRIDGE_PORT` | 端口，默认 18620 |
| `--host` / `CROLI_BRIDGE_HOST` | 监听地址，默认 `127.0.0.1`；改成非回环地址时必须设 API Key |
| `--api-key` / `CROLI_BRIDGE_API_KEY` | 访问代理要带的 `Authorization: Bearer <key>` |
| `CROLI_BRIDGE_ALLOWED_ORIGINS` | 允许的浏览器 Origin，逗号分隔；默认全部拒绝 |
| `CROLI_BRIDGE_FREE_ONLY=0` | 免费额度用完后允许扣积分余额 |
| `CROLI_BRIDGE_HOME` | 登录态目录，默认 `~/.config/croli-bridge`（Windows 为 `%APPDATA%\croli-bridge`） |

代理的准入规则：回环绑定时 Host 只能是 `127.0.0.1` / `localhost` / `[::1]` 加本端口；带 `Origin` 的请求（包括 `null`）不在白名单就拒绝；POST 必须是 `application/json`。

## 原理

- 聊天接口：`https://ds.croli.net/v1`，OpenAI 兼容
- 登录：`clerk.croli.net` 的 OAuth PKCE
- 免费模型要求每个请求带 `x-croli-device-id`、`x-croli-timestamp`、`x-croli-nonce`、`x-croli-signature` 四个头，签名用设备的 P-256 私钥对「方法、路径、时间戳、nonce、请求体摘要、Key 哈希」做 SHA-256 ECDSA
- 没有设备钥匙时，插件向 `api.croli.net` 申请 challenge 并注册一把新钥匙

## 安全

- 仓库和日志里不含任何令牌、设备私钥或 API Key
- 令牌只发给 `clerk.croli.net`、`ds.croli.net`、`api.croli.net`；云端路由只允许 `https://*.croli.net`
- 设备私钥存在本机 `croli-bridge-device.json`，登录态存在 Magpie 账户存储或 `auth.json`，POSIX 权限均为 `0600`
- 不关闭 TLS 校验

详见 [SECURITY.md](./SECURITY.md)。

## 开发

```bash
npm test            # Node
bun test tests/     # Bun（Magpie 用 Bun 跑插件）
npm run check
```

## 致谢与许可

MIT。本项目基于 [quinn929/magpie-croli-free](https://github.com/quinn929/magpie-croli-free)（其上游为 [GYSoaring/magpie-croli-local](https://github.com/GYSoaring/magpie-croli-local)），并参考了 [MYCF711/magpie-croli](https://github.com/MYCF711/magpie-croli)。详见 [NOTICE.md](./NOTICE.md)。
