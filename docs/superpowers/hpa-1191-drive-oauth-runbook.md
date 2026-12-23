# HPA-1191 Task 0 — Drive OAuth gate runbook

Status: code slice implemented and dummy-token tested. **Live gate smoke
completed on pre-prod** 2026-12-16 using the existing shared OAuth client
with a dedicated throwaway test account (owner-approved deviation
recorded below; see "Live gate checklist"). Done 2026-12-13: migration
`0010` applied to pre-prod D1, API slice deployed to pre-prod (consent
flags still `"false"`), one-time reset run and verified `remaining=0`.
Done 2026-12-16: throwaway account onboarded and Google-connected,
read-only consent + root save verified READY, natural expiry refresh
persisted, broader-scope pre-grant rejected from stored scope, repeat
sign-in preserved the grant, and revoke → reconnect restored READY.
Cleanup completed: pre-prod API redeployed with
`BETTER_AUTH_ALLOW_SIGN_UP=false` (consent flag remains `"true"` on
pre-prod only), and the throwaway email removed from the live Cloudflare
Access operator policy. No production Worker secret, client-id, or
config changed; the temporary consent-screen **test-user entry**
recorded below is production-visible (the shared client serves
production) until it is removed.

## Recorded current configuration

- `packages/dtx-api/wrangler.jsonc` lines 101 (production) and 168 (pre-prod)
  currently use the **same** Google OAuth client ID for both environments.
  A second client in the same project would not isolate consent screen,
  Drive API enablement, or publishing status, so the design originally
  required a separate Google Cloud **test project**.
- **Decision (owner, 2026-12-13): reuse the existing shared client for
  the live gate instead of provisioning a test project**, with a
  dedicated throwaway Google account (matching pre-prod app user) as
  the only test identity. Documented production impact: no Worker-secret
  or client/config changes (both secrets already set on the pre-prod
  worker; the existing client already serves pre-prod sign-in). The one
  temporary Console change: the throwaway gate account was added to the
  shared client's OAuth consent-screen **Test users** list so
  `drive.readonly` consent could be exercised while the client is in
  Testing. That tester entry is temporary and **must be removed when the
  remaining live acceptance is complete or waived** (unchecked items in
  "Live gate checklist"); until then arbitrary users still cannot
  consent to `drive.readonly`. Every grant-affecting experiment (D1
  reset is pre-prod-local; revoke/deny tests; broader-scope pre-grant)
  applies only to the throwaway account's grant to the shared client —
  production users' grants are untouched as long as the throwaway
  account is no real user's Google account. Consent-screen/publishing
  behavior measured is therefore production's, not a Testing-mode
  project's.
- Exact redirect URI (already registered on the shared client via
  existing pre-prod sign-in):
  `https://api.pre-prod.dtx.hapadona.com/api/auth/callback/google`
  (Better Auth base URL + `/callback/google` for the `google` provider).
- Console facts still to record for the existing shared client:
  user type (Internal/External), publishing status (Testing / In
  production), client ID, enabled APIs (Google Drive API), authorized
  scopes. Observed 2026-12-15 during the gate: the client behaves as
  **Testing / unverified for restricted scopes** — identity sign-in
  works for anyone, but the `drive.readonly` consent is rejected with
  `403 access_denied` ("app is currently being tested, and can only be
  accessed by developer-approved testers") for accounts not listed as
  test users. The throwaway gate account must be added under OAuth
  consent screen → Test users. Production consequence: arbitrary users
  cannot consent to `drive.readonly` until the app completes
  verification for that restricted scope (In production) — a rollout
  decision, not a code change. External/Testing grants carrying Drive scopes expire their
  refresh token after **seven days** — if the client is in Testing,
  recurring reconnect (Account page → Reconnect Drive backup
  access) is the supported path, and HPA-1046 must not promise unattended
  publication beyond that expiry. In-production use requires verifying
  restricted-scope/personal-use eligibility for `drive.readonly`.
  The publishing consent asks for `drive.file` in that same Google
  consent, so the Testing and verification notes above apply to it too.
  This runbook does not verify `drive.file`'s own consent behavior; check
  it on the live client before any production rollout.

## Better Auth 1.7.29 behavior (verified against frozen installed source)

Verified in `node_modules/better-auth` 1.7.29 after frozen install, against
the design's pinned references (`account.ts`, `link-account.ts`, `utils.ts`):

- `options.ts` now sets Google `accessType: 'offline'` (→ `access_type=offline`),
  `account.encryptOAuthTokens: true`, `account.updateAccountOnSignIn: false`,
  `accountLinking.allowDifferentEmails: false`, and
  `disabledPaths: ['/get-access-token', '/refresh-token', '/account-info']`
  (404 over HTTP; proven by integration test).
- `setTokenUtil` encrypts access/refresh tokens before storage (XChaCha20-
  Poly1305 under the auth secret); decryption falls back to plaintext only
  for legacy values. Refresh without a replacement refresh token preserves
  the already-stored (encrypted) refresh value verbatim.
- **idToken exception:** 1.7.29 link-account writes `idToken` directly —
  it is not encrypted by the flag. It is not a Drive credential; never log
  or use it for Drive. The reset below clears legacy idTokens.
- Trusted server-side Drive token resolution (`src/auth/driveToken.ts`)
  never calls BA's writing `getAccessToken` for Drive tokens: the row is
  selected by authenticated owner + provider `google` + Drive scope +
  non-null refresh token, expiry is decided locally on that snapshot
  (BA's five-second rule), unexpired tokens are decrypted read-only via
  BA's `decryptOAuthToken` util, and refreshes go straight to Google's
  token endpoint, persisted only through a conditional update requiring
  the full selected credential snapshot to still match. No
  browser/desktop token route exists.
- Audit of other responses: `/list-accounts` strips token fields
  (`parseAccountOutput`). `/account-info` is **disabled**, not merely
  profile-only: Better Auth 1.7.29 shares the same unconditional refresh
  writer between `/get-access-token` and `/account-info`, so enabling it
  would restore cleared/overwritten credentials (it is in
  `disabledPaths`, `options.ts`). No custom token-returning endpoint
  exists.

## Secrets (per isolated environment, before exposing Drive consent)

- `BETTER_AUTH_SECRET`: strong, stable, set as a Worker secret
  (`wrangler secret put BETTER_AUTH_SECRET --env pre-prod`), separate per
  environment, never in D1 or wrangler.jsonc vars.
- `GOOGLE_AUTH_CLIENT_SECRET`: the shared OAuth client's secret
  (existing-client gate path above), distinct from
  `BETTER_AUTH_SECRET`, also a Worker secret. Already set on both
  production and pre-prod workers; no change for the gate.
- Secret loss: ciphertext becomes unreadable and sessions may be
  invalidated. Recovery is deliberate: run the credential reset below,
  then reconnect/sign in. No rotation infrastructure (by design).

## Setup for publishing (HPA-1046)

Publishing needs the sign-in setup above, plus the steps below. Do them per
environment, in this order.

1. Google Cloud project: enable the **Google Picker API**, and create a
   browser API key restricted to the web app's origins (HTTP referrers).
   The account page loads Picker with that key.
2. OAuth consent screen: add the `drive.file` scope next to `drive.readonly`.
   The publishing consent requests both, and the API accepts only these two
   Drive scopes.
3. Web key: set `PUBLIC_GOOGLE_PICKER_API_KEY` as a variable on the web Worker
   in the Cloudflare dashboard, for each environment. Production and pre-prod do
   not declare it in `packages/dtx-web/wrangler.jsonc`, and `keep_vars` keeps
   the dashboard value across deploys. Local dev uses the top-level value in
   that file.
4. Consent flags: both are committed as `"false"`. `DRIVE_BACKUP_CONSENT_ENABLED`
   is in `packages/dtx-api/wrangler.jsonc`, and `PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED`
   is in `packages/dtx-web/wrangler.jsonc`. For each environment that should
   offer publishing, set both to `"true"` with a deploy-time `--var` override,
   as the live gate did. Do not commit `"true"`. Production stays `"false"`
   until its rollout is authorized.
5. Deploy in this order. The deploy scripts pass trailing arguments to
   `wrangler deploy` (after the D1 migrations), so the step 4 overrides go on
   the command line. Pre-prod, where consent is enabled:
    - **API first**: `bun run deploy:api:preprod --var DRIVE_BACKUP_CONSENT_ENABLED:true`.
      It applies the pending D1 migrations (`0011_drive_publications.sql` among
      them) and builds a second container image, `DriveZipPublisherContainer`,
      beside the BGM transcoder.
    - **Web second**: `bun run deploy:web:preprod --var PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED:true`.
      The web app calls publishing operations that only the new API serves. Use
      `--var`, not a build-time environment prefix: the account page reads
      `$env/dynamic/public`.
    - **Desktop last**: the `desktop-build-deploy.yml` workflow.
    - **Production** (`bun run deploy:api`, then `bun run deploy:web`): run without
      the overrides, so both flags stay `"false"` until its rollout is authorized.

## Rollout order (isolated environment only; production separately authorized)

Drive consent is **gated off by default in every environment**, on both
sides: `PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED` (web) and
`DRIVE_BACKUP_CONSENT_ENABLED` (API) are `"false"` in wrangler.jsonc for
local, production, and pre-prod. The account page renders no consent
action (and runs no probe) unless the web var is exactly `"true"`, and
the API Worker rejects any direct Drive-scope request to
`/api/auth/link-social` or `/api/auth/sign-in/social` with 403 unless
the API var is exactly `"true"`. When it is on, only the explicit
link-social action may ask for Drive scopes, and only `drive.readonly`
with optional `drive.file`; sign-in/social is refused if it asks for
them. Hiding the button is not the only defense. Gate matching
normalizes joined scope strings (whitespace/comma tokens) and blocks
every `auth/drive*` scope while gated off.
The Google provider also sets `includeGrantedScopes: false` (no folding
of earlier grants into a new flow), the Worker rejects client
`additionalParams.include_granted_scopes` overrides and direct
ID-token credential linking (supplied access/refresh tokens) on both
social paths, so requested scopes are the effective grant boundary.
Returned scopes are validated too, at the existing auth boundary: the
provider's `getAccountFields` hook (invoked by Better Auth before any
account write) rejects explicitly returned `auth/drive*` scopes outside
`ALLOWED_DRIVE_SCOPES` (`drive.readonly` and `drive.file`; any Drive
scope while the gate is off), the direct refresh path rejects broader
scopes explicitly returned by Google's token endpoint, and stored scope
metadata carrying a broader Drive grant is never treated as a usable
read-only grant. Publishing is the only path that uses `drive.file`:
the account page's Enable/Reconnect publishing actions request
`drive.readonly` and `drive.file` in one consent, and a publish runs
only on a grant that holds both scopes and a refresh token. The
backup-only action requests `drive.readonly` alone when the stored
grant is known to lack `drive.file` and has no publish folder;
otherwise it requests both, so a read-only consent cannot replace a
stored `drive.file` grant. The live gate
below still verifies Google's real returned-scope behavior; the
checklist alone is not the enforcement.
The Task 0 REST probe (`GET /drive-backup/probe`, including its
debug list/read operations) was **removed** in Task 1 and consolidated
into the owner-only GraphQL operations (`driveBackupStatus`,
`setDriveBackupRoot`, `discoverBackupFolders`, `simfileDriveBackup`):
listing is now root-scoped discovery only, and there is no debug file
read endpoint. Deploying this code alone never exposes Drive consent.

1. Deploy the encrypted-writers code to the isolated environment first.
   Confirm no older worker/preview sharing that D1 can still write
   plaintext tokens (list Workers Builds previews for the env).
2. Run the one-time Google credential reset (below) and verify the
   sanitized remaining-credential count is 0.
3. Only after step 2 is verified, enable consent for that isolated
   environment: set both `DRIVE_BACKUP_CONSENT_ENABLED` (API Worker vars)
   and `PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED` (web Worker vars) to
   `"true"` for that environment and redeploy both Workers. Keep both
   `"false"` in production until production rollout is separately
   authorized and step 2 has been repeated there.
4. Only then use Account → Enable/Reconnect Drive backup access. Fresh
   consent must return a refresh token; wrong-account/denied consent stays
   in setup/reconnect state (server verifies row by owner/provider/scope/
   refresh token and a live Drive request, never callback parameters).
   The account page displays success only after the owner-only GraphQL
   `driveBackupStatus` query reports a live-validated grant; `?linked=google`
   alone and Google-row existence are never treated as success. The grant
   is `READY`/`ROOT_REQUIRED` only after a live read-only Drive request
   succeeds with the resolved token; revoked grants (Drive 401/insufficient
   permission, or token-endpoint `invalid_grant`) report
   `RECONNECT_REQUIRED`, while transient provider failures report
   `UNAVAILABLE`. `setDriveBackupRoot` then validates the chosen folder
   live (folder MIME, not trashed, listable) before atomically saving
   `drive_backup_settings`.

### One-time reset (reviewed SQL; same statement as

`src/scripts/resetGoogleCredentials.ts`, which is what the tests exercise)

```bash
# Pre-prod example; substitute the authorized isolated database name.
wrangler d1 execute dtx-web-preprod --remote --command \
  "UPDATE account SET access_token = NULL, refresh_token = NULL, id_token = NULL,
     access_token_expires_at = NULL, refresh_token_expires_at = NULL, scope = NULL
   WHERE provider_id = 'google'"

# Sanitized verification (counts only, never token values):
wrangler d1 execute dtx-web-preprod --remote --command \
  "SELECT COUNT(*) AS remaining FROM account WHERE provider_id = 'google'
     AND (access_token IS NOT NULL OR refresh_token IS NOT NULL OR id_token IS NOT NULL
          OR access_token_expires_at IS NOT NULL OR refresh_token_expires_at IS NOT NULL
          OR scope IS NOT NULL)"
```

This preserves account row IDs, provider subjects, user links, password
credentials, users, sessions, and non-Google rows. Never run it on startup.
It does **not** revoke grants at Google; revoke separately (Google Account
→ third-party access) only if explicitly intended.

### Reconnect procedure

Account page → Reconnect Drive backup access → Google consent (prompt=
consent, login hint = account email) → GraphQL `driveBackupStatus` (owner-only) reports a
live-validated grant. Revoked/denied/wrong-account consent leaves it at
`SETUP_REQUIRED`/`RECONNECT_REQUIRED`.

Publishing has its own actions on the same page: Enable publishing and
Reconnect publishing access request `drive.readonly` and `drive.file` in
one consent. The backup action requests `drive.readonly` alone only for
a known backup-only grant (see the scope paragraph above).

## Live gate checklist (existing shared client + throwaway account)

- [x] Owner decision recorded above (shared client reuse, 2026-12-13);
      no test project or secret changes; the only Console change was the
      temporary test-user entry recorded above (to be removed when live
      acceptance completes).
- [x] Migration `0010` applied to pre-prod D1 (2026-12-13, sole pending
      migration; list verified empty afterwards).
- [x] API slice deployed to pre-prod (flags still `"false"`); one-time
      reset run on pre-prod D1 (1 Google row), verified `remaining=0`
      with the row preserved.
- [x] Throwaway Google account created by the owner. Pre-prod app user
      is created by first Google sign-in: sign-up is enabled on pre-prod
      only via the `BETTER_AUTH_ALLOW_SIGN_UP=true` deploy-time var
      (default off everywhere; production never sets it;
      `disableImplicitLinking` stays on). The throwaway account is not
      any real user's Google account.
- [x] Record the existing client's Console facts in this file: client ID
      is the shared pre-prod/production ID in `wrangler.jsonc`
      (`333977657035-u0r7jj85dv1fv9rqi32e7nl6qb2bn77i.apps.googleusercontent.com`);
      publishing status observed as **Testing** with a test-user
      allowlist (the throwaway needed to be added as a tester before
      `drive.readonly` consent); Google Drive API is enabled (live Drive
      root validation and status reads succeeded); user type was not
      separately inspected in Console (Testing/test-user behavior is
      consistent with External).
- [x] Enable consent on pre-prod only, via deploy-time runtime overrides
      (do not commit `"true"` to `wrangler.jsonc`): API
      `--var DRIVE_BACKUP_CONSENT_ENABLED:true`; web likewise with
      `--var PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED:true` (the account page
      reads `$env/dynamic/public`, so a build-time env var has no
      effect). Verified on the deployed versions (API gate passes
      requests to Better Auth instead of its 403; web version view shows
      the var `"true"`). Production stays `"false"` everywhere.
      (The Task 0 debug probe endpoint and its `DRIVE_BACKUP_DEBUG_ENABLED`
      flag were removed in Task 1; use the GraphQL operations above.)
- [x] Matching-email test account (owner-driven interactive smoke on
      pre-prod): fresh Google sign-up gave identity-only scope
      (`userinfo.profile,openid,userinfo.email`); Enable Drive backup
      access forced consent and stored identity scopes +
      `drive.readonly` only, with non-plaintext encrypted access/refresh
      tokens; root folder saved and status reached READY. Natural
      access-token expiry refreshed via `driveBackupStatus` and persisted a
      future expiry while preserving the encrypted refresh token and scope.
      Repeat normal Google sign-in (fresh browser profile) returned READY
      without clicking Enable, with scope/refresh token unchanged and
      expired access refreshed. Google Account revoke made the Account page
      report reconnect-required; Reconnect + Allow restored READY with the
      root row intact and fresh encrypted access/refresh tokens.
- [x] Previously-granted broader scope: granted `drive.file` to the test
      account via a manual OAuth URL, then ran the Enable flow; stored
      scope remained identity scopes + `drive.readonly` only (no
      `drive.file`), with fresh encrypted tokens. Recorded 2026-12-16,
      when `drive.file` was rejected everywhere; publishing now adds
      `drive.file` in its own consent, which this run did not exercise.
- [x] Inspect sanitized persistence booleans/counts after consent and after
      refresh (encrypted, non-plaintext) — never token values in evidence.
      Verified via D1: hex-only ciphertext for access/refresh tokens,
      lengths preserved/changed as expected, scope strings and expiry
      timestamps only.
- [x] Record the existing client's publishing status and its consequence:
      Testing would mean 7-day refresh expiry + recurring reconnect;
      In production requires restricted-scope/personal-use eligibility
      for `drive.readonly`. Decide before any production rollout
      (recorded above; production rollout remains blocked on Google
      verification for restricted `drive.readonly`).
- [ ] Remaining live-smoke items not exercised interactively in this run:
      nested synced My Drive/Computers folder discovery + file read,
      NFC/NFD name observation, desktop device-auth login, and
      denied/wrong-account consent clicks (the latter covered by
      dummy-provider automated tests).
