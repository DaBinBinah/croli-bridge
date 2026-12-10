import assert from "node:assert/strict";

import { CroliBridgePlugin as CroliLocalPlugin } from "../index.mjs";

const plugin = await CroliLocalPlugin({}, {});
const authorization = await plugin.auth.methods[0].authorize();
const result = await authorization.callback();

assert.equal(result.type, "success", result.error ?? "automatic discovery failed");

const url = new URL(result.metadata.baseURL);
assert.match(url.hostname, /^(?:127\.0\.0\.1|localhost|\[::1\])$/);
assert.match(url.pathname, /^\/r\/[^/]+\/v1$/);
assert.ok(result.access.length >= 8);

const loader = await plugin.auth.loader(async () => result);
assert.equal(loader.baseURL, result.metadata.baseURL);
assert.equal(loader.apiKey, result.access);

const models = await plugin.provider.models(null, { auth: result });
assert.ok(Object.keys(models).length > 0);

const usage = await plugin.auth.usage(async () => result);
assert.ok(usage.balance, usage.error ?? "credit balance missing");

console.log("live verification: OK");
console.log(`endpoint: ${url.host}${url.pathname.replace(/\/r\/[^/]+/, "/r/<redacted>")}`);
console.log(`models: ${Object.keys(models).length}`);
console.log(`account uid: …${String(result.uid).slice(-4)}`);
console.log(`credits: ${usage.balance}`);
