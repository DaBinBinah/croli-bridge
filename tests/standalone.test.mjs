import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createAuthStore,
  createStandaloneRuntime,
  createStandaloneServer,
} from "../src/standalone.mjs";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "croli-bridge-standalone-"));
}

function fakeHooks(log = []) {
  return {
    provider: {
      async models() {
        return { "gpt-6.1-sol": {}, "claude-opus-5.5": {} };
      },
    },
    auth: {
      async refresh(auth) {
        log.push(["refresh", auth.refresh]);
        return { access: "", refresh: "rotated", expires: Date.now() + 3600_000 };
      },
      async loader() {
        return {
          baseURL: "https://upstream.test/v1",
          apiKey: "upstream-key",
          async fetch(url, init) {
            const body = JSON.parse(Buffer.from(init.body).toString("utf8"));
            log.push(["chat", String(url), body.model, init.headers.authorization]);
            if (body.model === "boom") {
              const error = new Error("今日免费额度已用完");
              error.code = "CROLI_FREE_QUOTA_EXHAUSTED";
              throw error;
            }
            if (body.stream) {
              return new Response(
                'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
                { status: 200, headers: { "content-type": "text/event-stream" } },
              );
            }
            return Response.json({ choices: [{ message: { content: "hi" } }] });
          },
        };
      },
    },
  };
}

async function start(options = {}) {
  const dir = tempDir();
  const store = createAuthStore(dir);
  if (options.auth !== null) {
    store.write(
      options.auth ?? { refresh: "r1", expires: Date.now() + 3600_000, uid: "user_a" },
    );
  }
  const log = [];
  const runtime = await createStandaloneRuntime({
    env: {},
    store,
    hooks: fakeHooks(log),
  });
  const server = createStandaloneServer(runtime, { port: 0, ...options.server });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  // checkRequest 比对的是实际端口。
  server.removeAllListeners("request");
  const real = createStandaloneServer(runtime, { ...options.server, port });
  server.on("request", (request, response) => real.emit("request", request, response));
  return {
    base: `http://127.0.0.1:${port}`,
    log,
    store,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const JSON_HEADERS = { "content-type": "application/json" };

test("the proxy lists models and relays a non-streaming chat", async () => {
  const proxy = await start();
  try {
    const models = await (await fetch(`${proxy.base}/v1/models`)).json();
    assert.deepEqual(
      models.data.map((item) => item.id),
      ["gpt-6.1-sol", "claude-opus-5.5"],
    );

    const response = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "croli-bridge/gpt-6.1-sol", messages: [] }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, "hi");
    assert.deepEqual(proxy.log.at(-1), [
      "chat",
      "https://upstream.test/v1/chat/completions",
      "gpt-6.1-sol",
      "Bearer upstream-key",
    ]);
  } finally {
    await proxy.close();
  }
});

test("the proxy relays a streaming chat as SSE", async () => {
  const proxy = await start();
  try {
    const response = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, messages: [] }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.match(await response.text(), /data: \[DONE\]/);
  } finally {
    await proxy.close();
  }
});

test("the proxy answers 429 when the free allowance is used up", async () => {
  const proxy = await start();
  try {
    const response = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ model: "boom", messages: [] }),
    });
    assert.equal(response.status, 429);
    const body = await response.json();
    assert.equal(body.error.code, "CROLI_FREE_QUOTA_EXHAUSTED");
  } finally {
    await proxy.close();
  }
});

test("the proxy answers 401 before sign-in", async () => {
  const proxy = await start({ auth: null });
  try {
    const response = await fetch(`${proxy.base}/v1/models`);
    assert.equal(response.status, 401);
    assert.match((await response.json()).error.message, /croli-bridge login/);
  } finally {
    await proxy.close();
  }
});

test("the proxy refuses browser origins, foreign hosts and non-JSON posts", async () => {
  const proxy = await start();
  try {
    const origin = await fetch(`${proxy.base}/v1/models`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(origin.status, 403);

    const form = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    assert.equal(form.status, 415);

    const http = await import("node:http");
    const status = await new Promise((resolve, reject) => {
      const request = http.request(
        `${proxy.base}/v1/models`,
        { headers: { host: "evil.example" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end();
    });
    assert.equal(status, 403);
    assert.equal(proxy.log.length, 0);
  } finally {
    await proxy.close();
  }
});

test("the proxy requires its API key when one is set", async () => {
  const proxy = await start({ server: { apiKey: "local-secret" } });
  try {
    assert.equal((await fetch(`${proxy.base}/v1/models`)).status, 401);
    const ok = await fetch(`${proxy.base}/v1/models`, {
      headers: { authorization: "Bearer local-secret" },
    });
    assert.equal(ok.status, 200);
  } finally {
    await proxy.close();
  }
});

test("a non-loopback bind without an API key is refused", async () => {
  const runtime = await createStandaloneRuntime({
    env: {},
    store: createAuthStore(tempDir()),
    hooks: fakeHooks(),
  });
  assert.throws(
    () => createStandaloneServer(runtime, { host: "0.0.0.0" }),
    /API Key/,
  );
});

test("an expiring sign-in is refreshed and saved with owner-only permissions", async () => {
  const proxy = await start({
    auth: { refresh: "r1", expires: Date.now() + 1000, uid: "user_a" },
  });
  try {
    await fetch(`${proxy.base}/v1/models`);
    assert.deepEqual(proxy.log[0], ["refresh", "r1"]);
    const saved = proxy.store.read();
    assert.equal(saved.refresh, "rotated");
    assert.equal(saved.uid, "user_a");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(proxy.store.file).mode & 0o777, 0o600);
    }
  } finally {
    await proxy.close();
  }
});
