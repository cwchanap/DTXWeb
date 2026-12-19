# HPA-1103 — Implementation plan

[Design](../specs/2026-12-19-hpa-1103-remove-r2-zip-downloads-design.md) · [Linear](https://linear.app/cwchanap/issue/HPA-1103/dtxweb-remove-unreleased-r2-zip-downloads)

Baseline: main `f18e07bd`. Ship as one PR made of three commits, each of which passes its own checks on its own. Before coding, check main again for new references: `git grep -nE "PUBLIC_ENABLE_BLOG_DOWNLOAD|zipBuilder|rateLimiter|DownloadDropdown|bulkDownload|/downloads/"`.

## Task 1 — API: delete the archive routes

- [ ] `packages/dtx-api/src/index.ts`: delete the `routeDownloadSimfile`/`routeDownloadBulk` imports, `downloadSimfilePattern`, and both `/downloads` blocks (`:151-171`). Unmatched requests reach the existing `404 Not Found` at the end of the handler.
- [ ] Delete `rest/downloadSimfile{,.test}.ts`, `rest/downloadBulk{,.test}.ts`, `services/downloads{,.test}.ts`, `lib/zipBuilder{,.test}.ts` and `lib/rateLimiter{,.test}.ts`. Do not touch `workerLogger`, `sanitizeFilename` or `getSimfileOwner`, because each still has live callers.
- [ ] `lib/r2Files.ts`: delete `isPreviewKey` and `PREVIEW_FILENAMES` (`zipBuilder.ts` was the last runtime caller) and the `describe('isPreviewKey')` block in `r2Files.test.ts`. Keep `isPreviewMp3Key`, `listAllR2Objects` and `selectTopLevelFullTrackObject`. Reword the `db/queries.ts:1100` comment to name `preview.jpg`/`preview.mp3` directly.
- [ ] `src/index.test.ts`: remove the `./lib/rateLimiter` and `./lib/zipBuilder` mocks (and the `./lib/r2Files` `listAllR2Objects` stub if no remaining test needs it) and every `/downloads` test, including the "CORS-wraps 500 when downloadSimfile handler throws" case. If CORS wrapping of a thrown handler is not tested anywhere else, re-point that case at `/upload` or `/set.def` so the coverage stays.
- [ ] Remove `PUBLIC_ENABLE_BLOG_DOWNLOAD` from `src/env.ts`, from the three `wrangler.jsonc` blocks, and from every test `Env` fixture (`git grep -l PUBLIC_ENABLE_BLOG_DOWNLOAD packages/dtx-api`).
- [ ] `src/schema/simfile.ts:251-253`: replace the comment with "No R2 fallback: only external links are returned." Leave the resolver logic and `hasUploadedFiles` unchanged.
- [ ] `package.json`: drop the `jszip` devDependency, then run `bun install` to refresh `bun.lock`.
- [ ] Checks: `bun run --filter=dtx-api check`, `bun run --filter=dtx-api test`, then `bun run --filter=dtx-api gen-schema`. The generated schema should not change; if it does, stop and explain why.

## Task 2 — Web: external link only

- [ ] Delete `src/lib/components/DownloadDropdown{.svelte,.test.ts}`.
- [ ] Trim `src/lib/api/download.ts` down to `triggerBrowserDownload` and its `REVOKE_DELAY_MS` (the MusicXML export uses it). In `download.test.ts`, keep only that function's test. Remove the re-export at `src/lib/api/index.ts:5` and its assertion in `index.test.ts`. Delete the whole `vi.mock('$lib/api/download', ...)` block in `chart-detail-page.test.ts`, which mocks only deleted functions. `preview-page.test.ts` already mocks only `triggerBrowserDownload`, so leave it alone.
- [ ] In `ChartListItem.svelte` and `ChartListTableItem.svelte`, remove the `DownloadDropdown` import, the `enableDownload` prop and the `{#if enableDownload}` branch, and turn the `{:else if item.downloadUrl}` into the opening `{#if}`. Remove any import that becomes unused.
- [ ] `ChartList.svelte`: remove the `enableDownload` prop, `selectMode`, `selectedIds`, `bulkDownloading`, `supportsBulkDownloadStreaming`, `handleToggleSelect`, `clearBulkSelection`, `handleBulkDownload`, the streaming probe in `onMount`, the select/download toolbar (`:302-330`), the selection checkboxes in the table and card views, and the `enableDownload` pass-through to the item components.
- [ ] `ChartList.helpers.ts`: delete the `SaveFilePicker*`, `BulkDownloadTarget` and `FetchLike` types, the `*BULK_DOWNLOAD*` constants, and `supportsBulkDownloadStreaming`, `resetBulkSelection`, `canBulkSelect`, `bulkDownloadErrorKey`, `isAbortError` (bulk-only), `showBulkDownloadSaveFilePicker`, `streamToFile`, `submitBulkDownload` and `startBulkDownload`. Also delete the private `createBulkDownloadRequestInit` and `getResponseErrorMessage` (`:33-51`), whose only callers are the bulk requests, and the line-1 `$lib/api` import of `bulkDownloadBaseUrl`/`bulkDownloadHeaders`. `changePage` should return `{ currentPage } | null`, and `handlePageSizeChange` should return `{ pageSize, currentPage: 1 }`. Update `ChartList.svelte` callers to match.
- [ ] `routes/(blog)/blog/+page.svelte`: delete the env import (if it becomes unused) and `enableBlogDownload`, and render `<ChartList isBlog={true} />`. Drop the flag from the `blog-page.test.ts` env mock.
- [ ] Remove the flag from `packages/dtx-web/wrangler.jsonc` (×3), root and web `.env.types-only`, and `.env.example`. Then run `bun run --filter=dtx-web cf-typegen` to regenerate `worker-configuration.d.ts`.
- [ ] In `en.json`/`jp.json`, remove every key that no longer has a reference (candidates: `chart_actions.download_failed`, `chart_actions.downloading`, `chart_list.bulk_download_*`, `download_count`, `download_chart`, `select`, `cancel`, and `chart_actions.download`). Check each key with `git grep`.
- [ ] Tests:
    - `ChartList.test.ts`, `ChartListItem.test.ts` and `ChartListTableItem.test.ts`: remove `downloadSimfile`, `bulkDownloadBaseUrl` and `bulkDownloadHeaders` from their `$lib/api` mocks. Otherwise the `/downloads/` reference scan fails.
    - `ChartList.test.ts`: delete the bulk/select cases and the `resetBulkSelection` test. Keep the two paging tests (`:392-407`), but drop `selectedIds` from both expected objects. They still check the page bounds and the reset to page 1.
    - `ChartListItem.test.ts` and `ChartListTableItem.test.ts`: delete the dropdown cases. Assert three cases: a URL renders `<a href target=_blank rel=noopener>`; no URL renders the not-available state; `hasUploadedFiles: false` plus a URL still renders the link. Keep the existing Preview-link assertions.
- [ ] Checks: `bun run --filter=dtx-web check`, `bun run --filter=dtx-web test` and `bun run --filter=dtx-web lint:codegen`. Codegen should show no diff.

## Task 3 — E2E, config and docs

- [ ] `packages/e2e-web/setup/seed.sql`: add `download_url` to the column list, then:
    - set chart 1002 (published, has R2) to `https://drive.google.com/uc?export=download&id=e2e-both`. This is the "both" case.
    - leave 1004 (published, R2 keys, no URL) as it is. This is the "R2-only" case.
    - add 1005 `E2E Drive Only Chart`: published, URL `https://drive.google.com/uc?export=download&id=e2e-drive-only`, and no `dtx_files`, R2 objects or inventory. Add 1005 to the three `DELETE` lines and add `CHART_E_*` constants to `test-config.ts`. Make sure `prepare-stack.ts`/`seed-inventory.mjs` write nothing for 1005. Run the existing `blog.spec.ts`, `score.spec.ts`, `chart-list.spec.ts` and `auth-lifecycle.spec.ts` to confirm the extra row breaks no count or pagination assertion. 1005 belongs to the test user, so `/app/chart` shows five cards: update the "four cards" comment in `auth-lifecycle.spec.ts:21-22` and the seeded-ID list in `prepare-stack.ts:150,243`.
- [ ] `playwright.config.ts`: remove `PUBLIC_ENABLE_BLOG_DOWNLOAD` from the web env (`:62`) and from the `wrangler dev` vars (`:80`).
- [ ] Replace `blog-download.spec.ts` with `blog-external-download.spec.ts` (anonymous storage state). Block real Google traffic with `context.route('https://drive.google.com/**', r => r.fulfill({ status: 200, body: 'drive-stub' }))`. For both the card view and the table view (use the existing view toggle):
    - 1005: the Download link is visible, and clicking it opens a popup whose URL equals the seeded Drive URL. The card has no Preview link.
    - 1004: there is no Download link, the card shows "Download not available" (the table shows the disabled icon), and the Preview link is present.
    - 1002: both the Download link and the Preview link are present.
    - Neither view has a "Select" toggle or any button named `/download \(\d+\)/`.
    - Save full-page screenshots to `test-results/hpa-1103/{card,table}.png`.
    - Using the `request` fixture against the API URL: `GET /downloads/1002`, `POST /downloads/bulk` and `POST /downloads/bulk?validate=1` (JSON body `{ "ids": [1002] }`) all return `404` with body `Not Found`. `GET /local-r2/1002/song.dtx` still returns `200`.
- [ ] `auth-lifecycle.spec.ts` `downloads an owner-only unpublished chart only while authenticated`: rename it to `reads an owner-only unpublished chart only while authenticated` and retarget it from `GET /downloads/${CHART_C_ID}` to `POST /graphql` with `{ simfile(id: "${CHART_C_ID}") { id title } }`. Send it through `page.request` (with the session cookie) and expect no `errors` and `data.simfile.id === "1003"`. Then send it through a fresh anonymous context and expect `data.simfile` to be `null` and `errors[0].extensions.code === 'FORBIDDEN'` with `errors[0].path` equal to `['simfile']`. That is the `publicOrOwner` denial (`schema/builder.ts:70-90`, the same pair `simfile.test.ts:141-156` checks). Checking the code means a missing row or a resolver error cannot pass for a denial. Drop the `x-forwarded-for` header, which only the rate limiter needed. In `test-config.ts:29`, change the `CHART_C_ID` comment to "owner-only read proof".
- [ ] `editor.spec.ts` `loads editor page with specific simfile` opens unseeded ID `318`, and it passes on the empty editor shell even when loading fails (`editor/[[simfileID]]/+page.svelte:504-514`). Make it prove a real R2 load:
    - Switch it to `CHART_B_ID` (1002).
    - In `prepare-stack.ts:171-185`, also put `simfile-dtx/1002/set.def` (`#TITLE E2E Download Chart`, `#L1LABEL BASIC`, `#L1FILE song.dtx`) next to the existing `1002/song.dtx`.
    - Under `vite dev`, the editor fetches `${PUBLIC_SIMFILE_BUCKET_URL}/1002/set.def` and then the DTX from the web origin (`simFile.ts:103-111`, `playwright.config.ts:61`). In this test, use `page.route` to send those two requests to the Worker at `${apiURL}/local-r2/1002/…`, so the bytes come from local R2.
    - Assert something that only a loaded chart shows (the BASIC level is loaded and selected), and that no "Failed to load chart" toast appears.
    - Leave `preview.spec.ts` and its tempo fixture alone; its notation tests need them.
- [ ] `packages/common/src/lib/audio/previewAudioEngine.ts:106-108`: drop the `zipBuilder` reference from the comment.
- [ ] `CLAUDE.md:141`: replace the `rateLimiter.ts`/`zipBuilder` wording with: "the `RATE_LIMIT_API` KV namespace backs the score-upload rate limit via `context.ts`; worker-only `workerLogger` lives in `src/lib/`".
- [ ] Checks: `bun run lint`, `bun run format`, and `bun run --filter=@dtx/common check`.

## E2E acceptance (MCP-executed, web only, no native run)

The agent runs every step below through its tools. None of them needs a person.

1. **Reference scan.** `git grep -nE "PUBLIC_ENABLE_BLOG_DOWNLOAD|downloadSimfile|downloadBulk|zipBuilder|rateLimiter|DownloadDropdown|bulkDownload|startBulkDownload|isPreviewKey|/downloads/" -- . ':!docs/superpowers' ':!packages/e2e-web/blog-external-download.spec.ts'` returns no matches. The excluded spec is the one that asserts the retired paths return 404.
2. **Unit and type checks.** All of these pass: the `check` and `test` scripts for `dtx-api`, `dtx-web` and `@dtx/common`, plus `bun run lint`. `gen-schema` followed by `lint:codegen` leaves a clean tree.
3. **Backend and browser E2E (real Worker, real local D1 and R2).** Prerequisite: `E2E_USER_EMAIL` and `E2E_USER_PASSWORD` are set to the local test account, as in CI (`test-config.ts:10-24`). Without them the `chromium-auth` project is not defined, and `auth-lifecycle.spec.ts` and `score.spec.ts` are silently skipped (`playwright.config.ts:100-123`). Run `bun run e2e:web -- --project=chromium --project=chromium-auth blog-external-download.spec.ts blog.spec.ts chart-list.spec.ts auth-lifecycle.spec.ts preview.spec.ts editor.spec.ts score.spec.ts`. Naming both projects makes the command fail immediately if the auth project is missing, instead of passing without it. It must pass, and it covers:
    - the external link on cards and tables for all three seeded shapes, followed by real popup navigation;
    - the retired endpoints returning 404, including the `validate=1` variant, and an individual R2 asset returning 200;
    - an unpublished chart still being readable only by its owner, with anonymous reads denied as `FORBIDDEN` (`auth-lifecycle.spec.ts`, now over GraphQL);
    - the editor loading chart 1002's `set.def` and DTX from local R2 through the Worker and showing its BASIC level, and the preview page still rendering;
    - `uploadScores` still working through the retained `RATE_LIMIT_API` KV namespace, with its rate-limit tests in `score.test.ts`.
4. **Visual check.** The agent opens `test-results/hpa-1103/card.png` and `table.png`. No mock-up exists, so pass means: the Download and External Link controls match the existing `music-btn-primary` and slate icon styles, nothing is misaligned where the dropdown used to be, and there is no select checkbox or bulk toolbar. To repeat the check interactively, use Playwright MCP (`browser_navigate` to `/blog`, `browser_click` on the table toggle, `browser_take_screenshot`) against the same seeded local stack. Start that stack only after the user has explicitly authorised dev servers, as `CLAUDE.md` requires.

## Risks

- **Seed change spreads into other specs.** Adding row 1005 can shift list order or counts in `blog.spec.ts` (public list) and `auth-lifecycle.spec.ts` (`/app/chart` now shows five cards). Step 3 runs both on purpose.
- **Losing the auth E2E proof.** Deleting the `/downloads` auth test outright would drop the only end-to-end check that sessions gate unpublished charts. It is retargeted at GraphQL, not removed.
- **New `1002/set.def` object.** It makes `GET /simfiles/1002/set.def` return 200. It is an R2 object only, not a D1 inventory row, so `hasUploadedFiles` and the catalog are unchanged.
- **Locale keys shared outside bulk mode.** `select`, `cancel` or `chart_actions.download` may be used elsewhere. Delete a key only when `git grep` finds no reference.
