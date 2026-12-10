import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  parseProcessEnvText,
  readEnvironmentCandidates,
  readProviderCandidates,
} from "../src/discovery.mjs";

const BASE = "http://127.0.0.1:18616/r/abc123/v1";
const KEY = "test-key-123456";

test("reads a loopback provider from Magpie providers.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "croli-bridge-magpie-"));
  fs.writeFileSync(
    path.join(dir, "providers.json"),
    JSON.stringify({
      providers: [
        { id: "remote", chat: "https://example.com/v1", key: "remote-key-123" },
        { id: "local", name: "CroliLocal", chat: BASE, key: KEY },
      ],
    }),
  );

  const rows = readProviderCandidates(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].baseURL, BASE);
  assert.equal(rows[0].apiKey, KEY);
});

test("reads only complete loopback environment pairs", () => {
  const rows = readEnvironmentCandidates({
    OPENAI_BASE_URL: BASE,
    OPENAI_API_KEY: KEY,
    CROLI_FREE_RESOURCE_ENDPOINT: "https://example.com/v1",
    CROLI_FREE_CODEX_KEY: "remote-key-123",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].baseURL, BASE);
});

test("reads the Croli 0.0.19 free-device proxy from a macOS process environment", () => {
  const token = "a".repeat(64);
  const line =
    "74733 /usr/local/bin/claude " +
    "ANTHROPIC_BASE_URL=http://127.0.0.1:50596/r/example-route-0001 " +
    `ANTHROPIC_AUTH_TOKEN=${token} ` +
    "PATH=/usr/bin:/bin";

  const rows = parseProcessEnvText(line);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].baseURL, "http://127.0.0.1:50596/r/example-route-0001/v1");
  assert.equal(rows[0].apiKey, token);
});

test("keeps an OpenAI-compatible /r/<route>/v1 environment pair", () => {
  const line =
    "12345 codex " +
    "OPENAI_BASE_URL=http://127.0.0.1:50596/r/abc123/v1 " +
    "OPENAI_API_KEY=test-key-123456";

  const rows = parseProcessEnvText(line);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].baseURL, "http://127.0.0.1:50596/r/abc123/v1");
  assert.equal(rows[0].apiKey, "test-key-123456");
});

test("ignores remote hosts and incomplete process environments", () => {
  const remote =
    "12345 node ANTHROPIC_BASE_URL=https://example.com/r/abc " +
    "ANTHROPIC_AUTH_TOKEN=test-key-123456";
  const noToken =
    "12345 node ANTHROPIC_BASE_URL=http://127.0.0.1:50596/r/abc " +
    "ANTHROPIC_AUTH_TOKEN=";

  assert.equal(parseProcessEnvText(remote).length, 0);
  assert.equal(parseProcessEnvText(noToken).length, 0);
});
