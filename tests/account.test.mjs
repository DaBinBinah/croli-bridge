import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CROLI_CREDITS_BALANCE_URL,
  CROLI_CREDITS_BOOTSTRAP_URL,
  CROLI_TOKEN_URL,
  CROLI_USERINFO_URL,
  decodeJwtPayload,
  fetchCredits,
  readCroliAuthDocument,
  recoverySessionFile,
  refreshCroliAccount,
  resolveCroliAccount,
} from "../src/account.mjs";
import { setTimeout as delay } from "node:timers/promises";

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.synthetic-signature`;
}

function accountToken(sub = "user_synthetic_account_a", exp = Math.floor(Date.now() / 1000) + 3600) {
  return makeJwt({
    sub,
    exp,
    client_id: "client_synthetic",
  });
}

function writeCroliAuth(root, token, refresh = "refresh-synthetic") {
  fs.writeFileSync(
    path.join(root, "auth.json"),
    JSON.stringify({
      access_token: token,
      refresh_token: refresh,
      expires_at: decodeJwtPayload(token).exp,
    }),
  );
}

function tempCroli() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "croli-account-"));
}

test("reads auth.json and derives a stable uid from the JWT subject", async () => {
  const croli = tempCroli();
  const token = accountToken("user_account_one");
  writeCroliAuth(croli, token);

  const account = await resolveCroliAccount({
    croliDataDir: croli,
    env: {},
    fetchImpl: async (url) => {
      assert.equal(String(url), CROLI_USERINFO_URL);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            sub: "user_account_one",
            email: "one@example.test",
            name: "Account One",
          };
        },
      };
    },
  });

  assert.equal(account.uid, "user_account_one");
  assert.equal(account.accountId, "one@example.test");
  assert.equal(account.metadata.croliAccessToken, token);
  assert.equal(account.metadata.email, "one@example.test");
});

test("two Croli logins produce two distinct account identities", async () => {
  const croli = tempCroli();
  const fetchImpl = async (_url, init) => {
    const token = String(init.headers.authorization).replace(/^Bearer\s+/i, "");
    const sub = decodeJwtPayload(token).sub;
    return {
      ok: true,
      status: 200,
      async json() {
        return { sub, email: `${sub}@example.test` };
      },
    };
  };

  writeCroliAuth(croli, accountToken("user_account_a"));
  const first = await resolveCroliAccount({ croliDataDir: croli, env: {}, fetchImpl });

  writeCroliAuth(croli, accountToken("user_account_b"));
  const second = await resolveCroliAccount({ croliDataDir: croli, env: {}, fetchImpl });

  assert.notEqual(first.uid, second.uid);
  assert.notEqual(first.accountId, second.accountId);
});

test("reads the credits balance with the account JWT, not the local route key", async () => {
  const token = accountToken("user_credits");
  const credits = await fetchCredits(token, {
    fetchImpl: async (url, init) => {
      assert.equal(url, CROLI_CREDITS_BALANCE_URL);
      assert.equal(init.headers.authorization, `Bearer ${token}`);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            balance: 4900,
            trial: {
              active: true,
              dailyLimitCredits: 2000,
              usedCredits: 250,
              remainingCredits: 1750,
              nextResetAt: "2026-12-02T00:00:00.000Z",
              endsAt: "2026-12-08T00:00:00.000Z",
            },
          };
        },
      };
    },
  });

  assert.equal(credits.balance, 4900);
  assert.equal(credits.trial.used, 250);
  assert.equal(credits.trial.dailyLimit, 2000);
});

test("refreshes an expired account token and keeps the same uid", async () => {
  const croli = tempCroli();
  const uid = "user_refresh";
  const oldToken = accountToken(uid, Math.floor(Date.now() / 1000) - 60);
  const newToken = accountToken(uid, Math.floor(Date.now() / 1000) + 3600);
  writeCroliAuth(croli, oldToken, "refresh-old");

  const refreshed = await refreshCroliAccount(
    {
      uid,
      refresh: "refresh-old",
      metadata: {
        croliUserId: uid,
        croliAccessToken: oldToken,
        croliExpiresAt: new Date((Math.floor(Date.now() / 1000) - 60) * 1000).toISOString(),
      },
    },
    {
      croliDataDir: croli,
      env: {},
      fetchImpl: async (url) => {
        if (String(url) === CROLI_TOKEN_URL) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                access_token: newToken,
                refresh_token: "refresh-new",
                expires_in: 3600,
              };
            },
          };
        }
        assert.equal(String(url), CROLI_USERINFO_URL);
        return {
          ok: true,
          status: 200,
          async json() {
            return { sub: uid, email: "refresh@example.test" };
          },
        };
      },
    },
  );

  assert.equal(refreshed.uid, uid);
  assert.equal(refreshed.accessToken, newToken);
  assert.equal(refreshed.refreshToken, "refresh-new");

  const desktop = readCroliAuthDocument({ croliDataDir: croli, env: {} });
  assert.equal(desktop.document.access_token, oldToken);
  assert.equal(desktop.document.refresh_token, "refresh-old");

  const recovery = JSON.parse(
    fs.readFileSync(recoverySessionFile(uid, { croliDataDir: croli }), "utf8"),
  );
  assert.equal(recovery.userId, uid);
  assert.equal(recovery.access_token, newToken);
  assert.equal(recovery.refresh_token, "refresh-new");
});

test("refreshes a revoked token even when it has more than six hours left", async () => {
  const croli = tempCroli();
  const uid = "user_revoked_but_not_expired";
  const oldToken = accountToken(uid, Math.floor(Date.now() / 1000) + 12 * 3600);
  const newToken = accountToken(uid, Math.floor(Date.now() / 1000) + 3600);
  writeCroliAuth(croli, oldToken, "refresh-old");
  let exchanges = 0;

  const refreshed = await refreshCroliAccount(
    {
      uid,
      refresh: "refresh-old",
      metadata: {
        croliUserId: uid,
        croliAccessToken: oldToken,
        croliExpiresAt: new Date(
          (Math.floor(Date.now() / 1000) + 12 * 3600) * 1000,
        ).toISOString(),
      },
    },
    {
      croliDataDir: croli,
      env: {},
      fetchImpl: async (url, init = {}) => {
        if (String(url) === CROLI_USERINFO_URL) {
          if (init.headers.authorization === `Bearer ${oldToken}`) {
            return {
              ok: false,
              status: 401,
              async json() {
                return { error: "unauthenticated" };
              },
            };
          }
          assert.equal(init.headers.authorization, `Bearer ${newToken}`);
          return {
            ok: true,
            status: 200,
            async json() {
              return { sub: uid, email: "revoked@example.test" };
            },
          };
        }
        assert.equal(String(url), CROLI_TOKEN_URL);
        exchanges += 1;
        const body = new URLSearchParams(init.body);
        assert.equal(body.get("refresh_token"), "refresh-old");
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              access_token: newToken,
              refresh_token: "refresh-new",
              expires_in: 3600,
            };
          },
        };
      },
    },
  );

  assert.equal(exchanges, 1);
  assert.equal(refreshed.accessToken, newToken);
  assert.equal(refreshed.refreshToken, "refresh-new");
});

test("refreshes one shared account only once across concurrent plugin instances", async () => {
  const croli = tempCroli();
  const cache = path.join(croli, "cache");
  const uid = "user_shared_refresh";
  const oldToken = accountToken(uid, Math.floor(Date.now() / 1000) + 3600);
  const newToken = accountToken(uid, Math.floor(Date.now() / 1000) + 7200);
  let exchanges = 0;
  const fetchImpl = async (url) => {
    if (String(url) === CROLI_TOKEN_URL) {
      exchanges += 1;
      await delay(80);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            access_token: newToken,
            refresh_token: "refresh-new",
            expires_in: 7200,
          };
        },
      };
    }
    assert.equal(String(url), CROLI_USERINFO_URL);
    return {
      ok: true,
      status: 200,
      async json() {
        return { sub: uid, email: "shared@example.test" };
      },
    };
  };
  const auth = {
    uid,
    refresh: "refresh-old",
    metadata: {
      croliUserId: uid,
      croliAccessToken: oldToken,
      croliExpiresAt: new Date(
        (Math.floor(Date.now() / 1000) + 3600) * 1000,
      ).toISOString(),
    },
  };
  const options = {
    croliDataDir: croli,
    cacheDir: cache,
    env: {},
    fetchImpl,
  };
  const first = await import(`../src/account.mjs?lock=first-${Date.now()}`);
  const second = await import(`../src/account.mjs?lock=second-${Date.now()}`);

  const [a, b] = await Promise.all([
    first.refreshCroliAccount(auth, options),
    second.refreshCroliAccount(auth, options),
  ]);

  assert.equal(exchanges, 1);
  assert.equal(a.accessToken, newToken);
  assert.equal(b.accessToken, newToken);
  assert.equal(a.refreshToken, "refresh-new");
  assert.equal(b.refreshToken, "refresh-new");
});

test("uses a refresh winner's recovery even when this process sees invalid_grant", async () => {
  const croli = tempCroli();
  const cache = path.join(croli, "cache");
  const uid = "user_refresh_winner";
  const oldToken = accountToken(uid, Math.floor(Date.now() / 1000) + 3600);
  const newToken = accountToken(uid, Math.floor(Date.now() / 1000) + 7200);
  const recovery = recoverySessionFile(uid, { cacheDir: cache });
  const fetchImpl = async (url) => {
    if (String(url) === CROLI_TOKEN_URL) {
      fs.mkdirSync(path.dirname(recovery), { recursive: true });
      fs.writeFileSync(
        recovery,
        JSON.stringify({
          userId: uid,
          access_token: newToken,
          refresh_token: "refresh-winner",
          expires_at: Math.floor((Date.now() + 7200_000) / 1000),
          refreshed_at: new Date().toISOString(),
        }),
      );
      return {
        ok: false,
        status: 400,
        async json() {
          return { error: "invalid_grant" };
        },
      };
    }
    assert.equal(String(url), CROLI_USERINFO_URL);
    return {
      ok: true,
      status: 200,
      async json() {
        return { sub: uid, email: "winner@example.test" };
      },
    };
  };
  const auth = {
    uid,
    refresh: "refresh-old",
    metadata: {
      croliUserId: uid,
      croliAccessToken: oldToken,
      croliExpiresAt: new Date(
        (Math.floor(Date.now() / 1000) + 3600) * 1000,
      ).toISOString(),
    },
  };

  const refreshed = await refreshCroliAccount(auth, {
    croliDataDir: croli,
    cacheDir: cache,
    env: {},
    fetchImpl,
  });

  assert.equal(refreshed.accessToken, newToken);
  assert.equal(refreshed.refreshToken, "refresh-winner");
});


test("opens the credits account of a new Croli account, then reads its balance", async () => {
  const token = accountToken("user_new_credits");
  const calls = [];
  let opened = false;
  const credits = await fetchCredits(token, {
    fetchImpl: async (url, init) => {
      calls.push(`${init.method} ${url}`);
      assert.equal(init.headers.authorization, `Bearer ${token}`);
      if (url === CROLI_CREDITS_BOOTSTRAP_URL) {
        opened = true;
        return { ok: true, status: 200, async json() { return {}; } };
      }
      if (!opened) return { ok: false, status: 404, async json() { return {}; } };
      return { ok: true, status: 200, async json() { return { balance: 0 }; } };
    },
  });
  assert.deepEqual(credits, { balance: 0, trial: null });
  assert.deepEqual(calls, [
    `GET ${CROLI_CREDITS_BALANCE_URL}`,
    `POST ${CROLI_CREDITS_BOOTSTRAP_URL}`,
    `GET ${CROLI_CREDITS_BALANCE_URL}`,
  ]);
});

test("says the credits account is not open when Croli refuses to open it", async () => {
  const token = accountToken("user_refused_credits");
  let posts = 0;
  await assert.rejects(
    fetchCredits(token, {
      fetchImpl: async (url) => {
        if (url === CROLI_CREDITS_BOOTSTRAP_URL) posts += 1;
        return { ok: false, status: url === CROLI_CREDITS_BOOTSTRAP_URL ? 403 : 404 };
      },
    }),
    (error) => error.code === "CROLI_CREDITS_NOT_READY" && error.status === 404,
  );
  assert.equal(posts, 1);
});
