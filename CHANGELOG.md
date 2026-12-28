# Changelog

## 0.1.11

- Models no longer disappear when Croli is down, the network drops or the free pool has no key for a moment. The plugin used to hand Magpie an empty list; it now says the list could not be fetched, so Magpie keeps the last one.
- "账号已被封禁" is shown only when Croli says the account itself is banned. A refusal of one model or plan, or a firewall's block of an IP address, keeps Croli's own words. A ban answered with HTTP 401, or during device registration, is now recognized too.
- Model details corrected: real context windows (about 1M for the main models, where the plugin said 200K), `claude-sonnet-5` in the built-in list instead of `claude-sonnet-5-5`, and `gemini-4-argon` marked as text-only. For a model the plugin does not know, Magpie looks up its own model library.
- The daily first-chat reward (+200) is claimed only after a chat has really finished that day. The plugin no longer reports a finished chat at check-in when there was none. This also works with `auto_checkin` off.

## 0.1.10

- New plugin icon on Magpie's Plugins page.
- The README shows the author's X (Twitter) and GitHub links at the top, and an Author section near the end.

## 0.1.9

- A banned Croli account is now reported as banned when the plugin sets up its connection. Before, it was misreported as "Croli 拒绝了插件设备签名", and the plugin could go on to register another device for nothing.

## 0.1.8

- Clear messages for two common Croli failures: a banned account (`403 User has been banned`) and a Croli gateway outage (HTTP 530), instead of a raw status code.
- Streaming chats now ask for token usage (`include_usage`), so Magpie can count tokens. New option "回传 Token 用量", on by default.
- New option "请求限速", on by default: at most 20 chat requests a minute per account, the rest wait in line. Dense bursts are a known cause of Croli bans.
- The usage card keeps showing the last balance when Croli's credit API fails for a moment.
- New option "复用 Croli 客户端的设备钥匙（macOS）": turn it off and the plugin never reads the macOS keychain.
- README: added a FAQ.

## 0.1.7

- Fix sign-in failing with "Croli 积分接口 HTTP 404" on a new Croli account that never opened the desktop app: the plugin now opens the credit account the way the desktop app does (`POST /credits/v1/account/bootstrap`), then reads the balance.

## 0.1.6

- New logo.

## 0.1.5

- Follow Croli 0.0.22's desktop User-Agent.
- After an HTTP 429, hold that account's chat requests locally for the time Croli gave in `Retry-After` (10 seconds when it gave none, 5 minutes at most) instead of sending more.
- Cache the credit balance for 60 seconds, and a failed read for 5 seconds, so Magpie's card refreshes hit Croli less often.
- Cloud chat no longer has a 180-second total time limit, which cut long answers short; a connection that stays silent for 180 seconds is still closed.
- Add `npm run privacy`, a scan for credentials and personal data in tracked files, and run it in CI.

## 0.1.4

- `auto_checkin` no longer needs a chat: the plugin checks in as soon as Magpie starts and asks for the model list, then looks again every 30 minutes while Magpie stays open.

## 0.1.3

- New option `auto_checkin` (on by default): the first chat of the day checks in and claims the first-chat reward in the background, so it works without turning on Magpie's own daily check-in switch. It never delays or fails the chat; a failed attempt is retried after 30 minutes.

## 0.1.2

- Added the `croli-bridge` npm keyword so `keywords:croli-bridge` finds the package in Magpie's plugin search.

## 0.1.1

- Local route discovery no longer reads Magpie's `providers.json`: other providers' keys are none of this plugin's business.
- Standalone proxy: `croli-bridge checkin`, and a daily automatic check-in while `serve` is running.

## 0.1.0

First release of `croli-bridge`, derived from
[`quinn929/magpie-croli-free`](https://github.com/quinn929/magpie-croli-free) 0.6.3 (MIT).

- Provider id is `croli-bridge`; the entry `index.mjs` exports only the plugin function.
- New sign-in method "粘贴回调地址登录" for Magpie on a remote server or a desktop-less Linux box.
- New standalone OpenAI-compatible local proxy (`croli-bridge serve`) for clients other than Magpie:
  loopback-only by default, Host and Origin checks, JSON-only POST, API key required for non-loopback binds.
- Linux verified: web sign-in, plugin device key registration and signed chat work without the Croli desktop app.
- Kept from upstream: per-account device keys, free-allowance-only guard, credits, daily check-in, first-chat reward.
