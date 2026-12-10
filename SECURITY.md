# Security

## Credentials

This repository must never contain a Croli local route, API key, access token, or other live credential.

The plugin keeps the local API key in Magpie's account store. To distinguish Croli logins, read the credit balance and perform the daily check-in, it also reads the current Croli account JWT from `auth.json` and stores that JWT in Magpie's account store. The account JWT is sent only to Croli's official account endpoints (`clerk.croli.net` for profile/refresh, `ds.croli.net` for credits and check-in); it is never sent to the local model bridge or a third party.

The optional web sign-in uses Croli's public Clerk OAuth client with PKCE and a loopback redirect (`http://127.0.0.1:<ephemeral-port>/callback`). The access and refresh tokens it receives are stored only in Magpie's account store, are sent only to `clerk.croli.net` and `ds.croli.net`, and are never printed to logs, written to the repository, or attached to chat requests. The local callback server binds to `127.0.0.1`, checks the OAuth `state`, closes itself after the callback or the timeout, and never exposes the tokens in the browser page.

## Croli device key

On macOS, the cloud chat path first tries to reuse the device private key that the Croli desktop app already registered, from the login Keychain item `service=croli`, `account=secret:free-device-key`.

- The desktop key is read into process memory only. It is never written to the Magpie account store, repository, logs, or chat messages.
- It is used only to sign requests to `https://api.croli.net` and `https://ds.croli.net`.
- The derived `deviceId` is public and matches the device already listed in the Croli account.
- A per-account `csk` is obtained with that account's own web token and signed relay search. Accounts do not share `csk` values.

When the desktop key is unavailable or rejected, the plugin registers its own P-256 device for that Croli `uid` through the same challenge/register endpoints as the desktop app. This consumes one device slot for that account; Croli's own `account_device_limit` / `device_account_limit` errors are surfaced with a readable message.

- Plugin device keys are generated locally, one per Croli `uid`, and stored in `croli-bridge-device.json` under the current Magpie config directory.
- On POSIX the file is written with mode `0600`; on Windows it lives under the current user's `%APPDATA%\magpie` profile and relies on that profile's ACL.
- The file contains the plugin device private key, public key and device metadata. It never contains a Croli JWT, refresh token, `csk`, or chat content.
- Device private keys are never written to the Magpie account store, repository, logs, or chat messages.

`CROLI_DEVICE_KEY` (PKCS#8 base64/PEM) and `CROLI_DEVICE_KEY_FILE` are optional escape hatches for reusing a specific device key. Treat that value as a credential: do not commit it, paste it into chat, or include it in bug reports.

Automatic discovery reads credentials only from:

- environment variables
- the current user's Magpie provider configuration
- Croli logs, `auth.json`, and SQLite data under the current user's data directory

The plugin never writes local route credentials back to those files. When a Croli account session is refreshed, only the rotated Croli `auth.json` tokens are written back atomically, and only if the file still belongs to the same account.

## Network boundary

Discovered and manually entered local endpoints must use `localhost`, `127.0.0.1`, or `::1`. This prevents a local route credential from being sent to an arbitrary remote host.

The cloud chat path is separate and is restricted to `https://*.croli.net`. If the signed relay search returns any other host, the plugin refuses to use it and never sends the `csk` there.

The check-in path uses only `https://ds.croli.net/credits/v1/ops/home` and `https://ds.croli.net/credits/v1/ops/checkin` with that account's own JWT. It does not read or send the device private key, `csk`, chat content, or another account's token.

## Reporting

Please report a suspected credential leak privately through GitHub Security Advisories. Rotate or restart the affected Croli local bridge before sharing logs.
