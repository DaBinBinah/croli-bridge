import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeDesktopCredits,
  parseDesktopApiText,
} from "../src/desktop.mjs";

test("reads the local Croli server endpoint from a process command line", () => {
  const apis = parseDesktopApiText(
    "Croli --croli-server-url=http://127.0.0.1:63440 --croli-server-token=abcdefghijklmnop\n",
  );
  assert.deepEqual(apis, [
    {
      baseURL: "http://127.0.0.1:63440",
      token: "abcdefghijklmnop",
    },
  ]);
});

test("normalizes both desktop credit trial shapes", () => {
  assert.deepEqual(
    normalizeDesktopCredits({
      balance: 2400,
      trial: {
        active: true,
        dailyLimit: 2000,
        used: 400,
        remaining: 1600,
        nextResetAt: "2026-12-09T00:00:00.000Z",
      },
    }),
    {
      balance: 2400,
      trial: {
        active: true,
        dailyLimit: 2000,
        used: 400,
        remaining: 1600,
        nextResetAt: "2026-12-09T00:00:00.000Z",
        endsAt: undefined,
      },
    },
  );
});
