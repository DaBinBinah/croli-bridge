# Releasing

## One-time npm setup

Trusted Publishing lets GitHub Actions publish with a short-lived OIDC token, so no npm token or 2FA code is stored in this repository.

The npm account must have interactive 2FA enabled before npm will let you create the trust relationship. If 2FA is off, enable it first in **Account Settings → Two-factor authentication**.

### Option A: CLI

```bash
npm trust github croli-bridge \
  --file publish.yml \
  --repo DaBinBinah/croli-bridge \
  --allow-publish
```

The command asks for the current 6-digit 2FA code. It creates the same relationship as the website form.

### Option B: website

1. Open the npm package page and go to **Settings → Trusted Publisher**.
2. Choose **GitHub Actions**.
3. Set:
   - Owner: `DaBinBinah`
   - Repository: `croli-bridge`
   - Workflow filename: `publish.yml`
4. Save the publisher.

The package is `croli-bridge`:
<https://www.npmjs.com/package/croli-bridge>

## Normal release

1. Update `version` in `package.json` and add the matching entry to `CHANGELOG.md`.
2. Run:

   ```bash
   npm test
   npm run check
   ```

3. Commit the release, tag it, and push the tag:

   ```bash
   git tag vX.Y.Z
   git push origin main --tags
   ```

4. The `Publish` workflow runs on the tag, verifies the package, and runs `npm publish --provenance --access public`.
5. Confirm the result:

   ```bash
   npm view croli-bridge version dist-tags --json
   ```

## Fallback

If Trusted Publishing has not been configured yet, publish locally with a granular access token that has **Bypass 2FA** enabled. Keep that token only in your local npm config or a local file; never commit it.
