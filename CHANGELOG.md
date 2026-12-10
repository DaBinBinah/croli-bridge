# Changelog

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
