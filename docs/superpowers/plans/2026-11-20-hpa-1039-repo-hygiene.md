# HPA-1039 — Repository hygiene: single-PR implementation plan

**Status:** Design/plan draft only. Perform the implementation, tests, MCP acceptance and review fixes on **this same PR**; do not open a second implementation PR.  
**Linear:** https://linear.app/cwchanap/issue/HPA-1039/dtxwebmaintenance-repo-hygiene-shared-packages-from-source-ci-type  
**Design:** [2026-11-20-hpa-1039-repo-hygiene-design.md](../specs/2026-11-20-hpa-1039-repo-hygiene-design.md)  
**Inspected main:** `75c6d132becf5593c7ce1ab37a338ee84ef6b9ce` (2026-12-02 Vancouver; 111 commits after `3c11a9b`, 216 after `59edbe8`). #364, #365 and #377 are merged. HPA-1037 is Done. Rebase/inspect again before implementation.  
**Dependencies:** None. HPA-1037 is Done; HPA-1039 is the remaining unfinished prerequisite for HPA-1042. [HPA-1261](https://linear.app/cwchanap/issue/HPA-1261) (SvelteKit 3 / Vite 8) is related but separate and not a blocker.  
**PR strategy:** One PR/branch, incremental commits for reviewability. No art/SFX work.

## Baseline changes since original planning

- Core HPA-1039 work remains outstanding: dist package exports, two UI components in a separate workspace, missing desktop `check` task/production CI type gate, no-op autosave, Play Game links, 90% Codecov statuses, and harness test runner all still exist.
- HPA-1037 is Done. Both #364 and #377 are merged. Preserve the current typed Button/Modal props (optional `open`), jest-dom `/vitest` setup/stub fixes, web `svelte-kit sync --mode types-only` check scripts, note-group/undo/cut and right-click dirty tracking, MIDI re-hit behavior, and expanded R2 exact-match/fallback regressions. The four Turbo self-build overrides are confirmed present on main; remove them as part of the migration. No related open PR needs coordination.
- HPA-1261 now owns the coordinated SvelteKit 3 / Vite 8 and adapter upgrade. Keep #366 on the checked-in Svelte 5 / Kit 2 / Tailwind 4 / Vite 6 stack; do not roll major upgrades or native dependency changes into the hygiene work. Use the current lockfile rather than the November snapshot.
- Three additional concrete consumer surfaces must migrate with common exports: web and desktop Tailwind source scans, web E2E direct common imports and TS path, and Wrangler root/encoding aliases. Also replace the E2E login seed's live import from the obsolete Supabase migration module before deletion.
- Run seeded browser/Worker tests only in a disposable checkout: `prepare-stack.ts` deletes local `.wrangler/state` recursively. Do not run against developer state or production.

## Proposed work and targeted files

| Phase | Files/areas | Observable exit condition |
| --- | --- | --- |
| A. Workspace exports | `packages/common/package.json`, `packages/common/src/lib/{index,components,game,audio,encoding}.ts`, `scripts/fix-extensions.js`, `turbo.json`, root `package.json`/`bun.lock` | Web/API/desktop resolve common without `dist` or shared build |
| B. UI package merge | `packages/ui-components/**`, `packages/common/src/lib/components/{Button,Modal}.svelte`, `components.ts`, all UI imports and tests/mocks | Same components rendered through `@dtx/common/components`; old package fully gone |
| C. Config/CI gates | Web/desktop Vite, Vitest, Svelte and TS config and Tailwind CSS; API TS/Vitest/Wrangler; web E2E TS config, `.github/workflows/{lint-and-format,unit-test,e2e-test,desktop-e2e-test,desktop-build-deploy}.yml` plus other scripts referring to old builds; `.github/scripts/ci-affected-scope.{sh,test.sh}` | `bun run check` genuinely gates all four production packages, including desktop |
| D. Dead code | `packages/dtx-web/src/routes/(game)/game`, `(app)/+layout.svelte`, common `game/scenes/MainMenu.ts`, `game.ts`, `game/main.svelte`, `Editor.ts`; obsolete scripts, mocks and utils; `packages/e2e-web/setup/seed-better-auth-user.ts` | Editor/Preview work, no dead route/nav/timer or stale references |
| E. Dependencies/UX/docs | Root/web/desktop/API `package.json`, `bun.lock`, `CLAUDE.md`, `.cursor/`, finished plans/specs, web inline SVG sites, misspelled symbols | Clean dependency graph, current instructions, visually consistent icons |
| F. Test policy | `codecov.yml`, `packages/e2e-desktop/**/*.test.mjs`, e2e-desktop `package.json`, CI, `CLAUDE.md` | Informational patch coverage, 80% project target, integration tests stay |

## Task 0 — Rebase and constrain the diff

1. Rebase the existing #366 branch on latest `main` (216 commits behind at this review; no new PR). All #364/#365/#377 changes are on main. Take the merged implementations as baseline, keep the new chart and undo regressions, and remove the now-merged test-build overrides in Task 1. Record fresh package check results before deciding what residual type fixes are needed; neither the old Linear diagnostic counts nor #364's earlier green report proves the current monorepo status. Avoid replaying already-merged fixes or chart-format redesign.
2. Search every deletion target with `rg` (both source and CI/scripts), and capture short before-state screenshots of the web expanded/collapsed nav and a Button/Modal/editor icon. The Linear issue has no mockup.
3. Verify live `backfill-bgm-m4a.ts` execution status only if it can be established from existing artifacts/operations. Otherwise retain the script; its optional deletion is **not** an acceptance blocker.
4. Avoid broad dependency refreshes and unrelated refactors. Lockfile updates use Bun 1.3.9. Create an isolated disposable worktree for clean-install/negative type probes and seeded Playwright/MCP Worker runs; the existing E2E setup clears local `.wrangler/state`.

**Exit:** one scope checklist, baseline screenshots and no duplicated pending PR fixes.

## Task 1 — Convert common to workspace source exports

1. Update all existing common package export entries (root, components, game, audio, encoding) to actual `src/lib/*.ts` sources with conditions suitable for Svelte/Vite/Bun/Workers. Drop `dist`-only `types`/`svelte` and `files` metadata. Do **not** add `./audio` to root imports: it currently causes eager browser `XAaudioContext` construction and risks SSR. Keep `./encoding` separately exported even if audio becomes lazy: it is the server-safe API entry point for encoding, level normalization and SET.def helpers, without Svelte/store dependencies. Preserve all existing public MIDI, timing and chart APIs.
2. Remove common's `build`, `prepack`, publint and `fix-extensions.js` scripts and dependencies that no longer have a consumer; retain the existing source Svelte checks and Vitest. If a package/dev entry is still used for local development, leave it alone.
3. Remove redundant common package aliases in common/web/desktop Vite, Svelte, Vitest and TS settings, API `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, and `packages/e2e-web/tsconfig.json` where normal package resolution works. Preserve legitimate `@`/`$lib`, test-only dependency stubs, environment aliases, and export boundaries. Web E2E now directly imports common for MIDI download reparsing; keep its workspace devDependency and verify typecheck/fixtures. Replace `workspaceService.test.ts`'s undeclared `@dtx/common/audio/reference` deep import with the existing public `normalizeAudioReference` export (partial actual mock); audit remaining deep-path mocks/imports and use explicit public exports. Do not add wildcard package exports. Resolve any Svelte component/Worker SSR import failures at the package boundary rather than adding a second built artifact.
4. Replace web `packages/dtx-web/src/app.css` and desktop `packages/dtx-desktop/src/renderer/src/assets/base.css` `@source .../@dtx/common/dist` directives with the appropriate relative path to `packages/common/src/lib` (respectively `../../common/src/lib` and `../../../../../common/src/lib`). Check generated CSS and the moved Button/Modal classes in actual production-like client builds without common dist.
5. Update `turbo.json` to remove `^build` from `test` and `test:coverage` (not unrelated application build dependencies). Remove all four now-merged #377 overrides: `@dtx/common#test`, `@dtx/common#test:coverage`, `@dtx/ui-components#test`, `@dtx/ui-components#test:coverage`. They currently explicitly depend on their own `build` task as well as `^build`. Retain necessary SvelteKit sync/type generation independently of packaging; preserve the `.svelte-kit` test-discovery exclusions. Prove direct and parallel test/coverage runs work on a fresh checkout without generating common dist.
6. Check that common `test`/`check`, consumers' tests and E2E TypeScript resolution work after deleting common `dist`. Verify Turbo cache invalidation: with a common-source-only edit, downstream check/test/coverage tasks cannot incorrectly reuse a stale success. Use `turbo run ... --dry=json` to verify hashes or disable affected task caching if needed; no additional build framework.

**Exit:** a clean checkout can typecheck/test web, desktop, common and API without a common package build; preview Worker import avoids browser-only initialization.

## Task 2 — Fold UI package and remove alias/mocks

1. Move `Button.svelte` and `Modal.svelte` into `packages/common/src/lib/components/` and export them from `components.ts`. Move the current merged components, preserving #364's typed `$props` interfaces and optional Modal `open`, as well as the updated Vitest jest-dom setup. Declare `clsx` directly in common because Button imports it. Verify both clients' source-scanned Tailwind CSS contains the moved component classes.
2. Switch web and desktop imports to `@dtx/common/components`, and switch tests to real components where feasible. Drop exact-path UI mocks only when they no longer serve a test; preserve useful tests of modal portal/ESC/confirm and button classes/disabled behavior without testing private members.
3. Search for external `cn` imports; move it only if real consumers need it, otherwise delete it and its dependencies. Remove the entire UI package, workspace entry, stale Vite/Vitest aliases, TS includes, `__mocks__/@dtx/ui-components`, CI labels/path filters, docs and package-specific install hooks.
4. Update `bun.lock` in one frozen-install-safe change. Catch unreferenced `shadcn-svelte`, `tailwind-variants`, `tailwind-merge`, etc. **Only** remove dependencies after a usage check.

**Exit:** no references to `@dtx/ui-components` anywhere in runtime/tooling; web and desktop buttons/modals still function and look the same.

## Task 3 — Make typechecking and CI accurate

1. Add `"check": "bun run typecheck"` (or equivalent) to desktop. Ensure common, web, desktop and API all execute via root `bun run check`; the existing e2e and infrastructure checks may continue to run.
2. In `.github/workflows/lint-and-format.yml`, replace the redundant shared build step with `bun run check` **when any production code/package/lockfile/CI config is affected**. #364 has already updated web `check` and `check:watch` to run `svelte-kit sync --mode types-only`. Preserve this and the existing schema/codegen verification order; replace the extra `dtx-web build -- --mode types-only`/sync fallback with the minimal type generation actually required (or remove it if the current check script suffices). Avoid duplicate E2E/infrastructure check invocations when the root task runs them. Do not allow the affected-scope detector to report a code PR as docs-only. An uncertain detector result must run checks rather than skip them.
3. In `unit-test.yml`, `e2e-test.yml`, `desktop-e2e-test.yml` and any other workflows/scripts with `bun run --filter=@dtx/common build` or `@dtx/ui-components build`, remove the stale step. Update `desktop-build-deploy.yml` and all workflow `paths` filters as necessary. Keep real web/desktop/API application builds.
4. Update `.github/scripts/ci-affected-scope.sh` package enumeration (remove `@dtx/ui-components`), update its tests, and review root `package.json`, `.cursor/install.sh` and any CI helper. Do not accidentally skip changed common/UI code.
5. Run `check` on a clean checkout; fix current residual production/test errors with meaningful types, not the stale November error inventory. #364's common/web/UI fixes already landed. #377 also removed redundant imported Worker `ExecutionContext` types from upload/download routes; preserve the current global Worker context contract and only change it if the fresh API check reproduces a mismatch. Do not silence diagnostics or exclude tests merely to pass.
6. In a disposable worktree, introduce and then revert one simple type error per production package; confirm the exact root/CI check command returns nonzero each time. No intentional errors are committed.

**Exit:** all four production packages are gated and code changes cannot bypass type checks; CI script/scope regression tests pass.

## Task 4 — Delete genuinely dead runtime paths

1. Remove `/game` page and `MainMenu` Phaser scene. Delete **both** normal and collapsed Play Game nav links; remove any `MainMenu` registration/import in game entry points and dependent unit fixtures. Keep `/editor`, game Preview, and genuine navigation intact.
2. Remove no-op `autoSaveChart`, `autoLoadChart` and the two-second delayed callback in common `Editor.ts`, including timer teardown, placeholder comments and the awaited no-op call. `clearTempStorage()` calls `setDirty(false)`; verified current code search finds only its definition/test, but recheck callers and preserve any necessary explicit dirty reset before deleting it. Keep `isDirty` for preview rebuilding, `isInitializing`, the note-modified callbacks, note/store synchronization, and actual save/export. Keep #377's merged explicit right-click `setDirty(true)` and grouped note undo/cut restoration while dropping the debounced no-op save. Update `Editor.test.ts` assertions tied only to `autoSaveTimeout`/`debouncedAutoSave` and delete tests for removed no-op APIs, but retain the observable note/group, dirty-state, scene and preview regressions. Check import/restart/teardown behavior after removing the `await` boundary. Reuse or extend focused public regression coverage for delete/cut/undo → preview rebuild → export, not timer implementation tests.
3. After rechecking usage, delete `common/utils/path.ts`, web `constant.ts`, root `__mocks__/winston.ts`/`node-fetch.ts`. Before removing the obsolete Supabase migration, decouple `packages/e2e-web/setup/seed-better-auth-user.ts`: currently it imports `generateAuthMigrationSql` from `dtx-api/auth-migration`. Replace with the minimal current Better Auth user/credential-account SQL fixture using the existing Better Auth `hashPassword` function, SQL-safe quoting, verified email and millisecond timestamps. Retain `TEST_USER_ID`, email/password, credential account ID convention and owner relationships so existing seeded chart/score rows still match. Declare direct test-only Better Auth dependency aligned with API's installed version if needed. Then delete the migration script/test/fixture, API `./auth-migration` export and `auth:migrate`; remove the E2E `dtx-api` workspace dependency only if no remaining imports require it. Keep Better Auth runtime, migrations and schema generation. Run auth lifecycle/device authorization/score specs using configured local credentials so authentication is actually exercised.
4. Keep `backfill-bgm-m4a.ts` unless verified executed. Update any app/CI/docs references when files are deleted.

**Exit:** no reachable dead route or placeholder auto-save, while editor and preview still load/save and current auth/API works.

## Task 5 — Dependency/docs/symbol/icon hygiene

1. Confirm and remove root `@wdio/native-utils` + override and `@types/eslint`; web `@iconify/svelte`, `tslib`, `vite-tsconfig-paths`; desktop JS plugin-dialog/opener/updater package declarations **only if there are no JS imports**. Leave Tauri Rust plugin declarations. Regenerate `bun.lock` once and check frozen install; allow no unrelated version bump.
2. Remove finished historical specs/plans (including `docs/plans/` and obsolete May requirements) **only after checking issue/PR completion**; preserve runbooks, linked active design plans (including this ticket), and any necessary architecture reference. HPA-1037 is now Done and its docs are eligible for cleanup only after checking links and whether HPA-1042 still needs their design context. Do not delete the related regression tests. Update links from readmes/CLAUDE. Do not wipe this PR's own spec/plan while HPA-1039 is open.
3. Refresh `CLAUDE.md` (8→7 package inventory, no build-first instructions, revised E2E/test mocks, latest scene list); `AGENTS.md` is a symlink, so do not duplicate edits. Remove obsolete `.cursor/` bootstrap leftovers and any references to them.
4. Rename `Mesaure`/`Offest` identifiers and references across source/tests in one mechanical pass, against the merged #365/#377 code. There is no requirement to preserve the misspelling for compatibility; keep serialized DTX data formats unchanged.
5. Convert web's inline SVG icons to the **already installed** `@lucide/svelte` where an equivalent icon exists. Keep size/stroke, accessible labels and spacing. Don't replace non-equivalent bespoke visuals just to reach a target count; note exceptions in the PR. No new image assets.

**Exit:** clean usage search/lockfile, no stale docs/scripts, visual identity stable.

## Task 6 — Coverage and lightweight testing rules

1. In `codecov.yml`, make **patch** `informational: true`, lower **project** target to `80%` and verify actual reports. Keep project coverage visible; do not add another service or invented branch-protection policy.
2. Remove e2e-desktop harness self-test `*.test.mjs` files, the now-unused dedicated `scripts/run-harness-tests.mjs` runner and `test:harness` script/workflow calls, **not** the underlying E2E harness implementation or integration tests. Ensure e2e-desktop's actual `e2e:build`/`e2e:run` still work.
3. Add to `CLAUDE.md`: test behavior through public APIs and avoid private-member assertions. Do not mass-prune old unit suites. Add only targeted tests for moved components, removed navigation and changed visible behavior.

**Exit:** coverage policy matches the ticket; no harness self-test CI; real E2E remains a gate.

## Task 7 — Run end-to-end verification and finish **this PR**

Use Bun `1.3.9` and the current repo scripts on the implementation SHA. Run clean-install checks with no common dist; run the seeded E2E command and infrastructure shell tests from a disposable checkout, not a developer state directory. Configure the local E2E credentials so authenticated projects cannot silently skip:

```bash
bun install --frozen-lockfile
bun run --filter=@dtx/common test
bun run --filter=dtx-web test
bun run --filter=dtx-desktop test
bun run --filter=dtx-api test
bun run check
bun run test:coverage
bun run --filter=dtx-web build
bun run --filter=dtx-api build
bun run --filter=dtx-desktop build:renderer
bun run fixtures:verify
bun run --filter=dtx-e2e-web e2e
.github/scripts/ci-affected-scope.test.sh
bun run lint
bunx prettier --check .
```

Existing CI also runs the desktop Tauri macOS/Windows build, WebdriverIO desktop E2E, native Rust tests and Codecov. Do not silently call a draft PR green: `lint-and-format`, `unit-test`, `e2e-test`, and `desktop-e2e-test` jobs currently skip drafts. After implementation and self-checks, mark **this same PR** ready to trigger real CI, verify the checks, and address review comments in the same branch. A separate implementation PR is prohibited.

**MCP-driven UI E2E (one web platform is sufficient for shared UI; retain existing desktop CI E2E):**
1. Start the existing seeded Playwright web/API environment using `packages/e2e-web/playwright.config.ts`. Through **Playwright MCP**, visit the authenticated `/app/chart`, editor, and preview; assert real chart list and editing workflow, right-click note deletion/cut/undo with preview rebuild, chart download/export, and absence of Play Game in both sidebar modes. Use the existing authenticated fixture with the replacement seed implementation.
2. Open and close a Modal via button and Escape/backdrop; exercise enabled and disabled Button behavior. Check no regressions in chart management and editor preview. Prefer extending existing Playwright tests instead of inventing a duplicate framework.
3. Capture desktop-width and narrow-width screenshots of expanded/collapsed navigation, editor toolbar and modal. Compare against pre-change screenshots (there is **no Linear UI mockup**): icon meaning, size, colors, alignment, contrast, text wrapping, click targets and clipping. Add screenshots/observations to this PR as evidence; no human acceptance criterion.
4. Preserve existing desktop renderer tests/build and ordinary macOS/Windows CI build/E2E jobs. No additional native acceptance run or sign-off is required for shared frontend changes; the MCP web acceptance suffices unless platform-specific work is introduced.

**MCP-driven backend E2E (required because API package/config changes):**
1. Boot the actual `dtx-api` Worker with the existing seeded local D1 stack (reuse web E2E setup, not mocks). Via MCP HTTP/browser, `GET /healthz` and `GET /graphql?query=%7B__typename%7D`; both must return successful real Worker responses without common `dist`.
2. Authenticate using the decoupled Better Auth seed, exercise at least one existing D1-backed chart query and seeded score flow through the GraphQL endpoint (or authenticated web app), checking response schema/content and no regression in Better Auth. Exercise the seeded mixed SET.def/R2 catalog fixture and run existing MIDI converter E2E download/reparse checks; ensure server-safe encoding imports and new common exports preserve HPA-1037 behavior. Record request/response evidence in this PR. Unit tests alone do not satisfy backend acceptance.

## End-to-end acceptance checklist

- [ ] Root `bun run check` runs (and fails appropriately for type errors in) common, web, desktop and API; affected-scope tests guard code changes, and no CI check is silently skipped for a code PR.
- [ ] From a **clean checkout with no common dist**, `bun install --frozen-lockfile`, tests/coverage/check, lint/format and web/API/desktop builds pass; no common/UI-package build steps remain in scripts/workflows.
- [ ] No UI package, obsolete UI mocks, stale package aliases, unused checked dependencies or dead `/game` + `MainMenu` remain; both nav modes hide Play Game. Editor/Preview, button/modal and actual save/export continue to work, including Tailwind-generated styling from common source with no dist. No incorrect downstream Turbo cache hits after a common-source-only change.
- [ ] No no-op editor auto-save timer remains; actual chart workflow does not lose data or crash during editor restart/teardown; delete/cut/undo still marks the editor dirty and rebuilds preview correctly.
- [ ] Existing web/desktop/common/API unit tests, web E2E (including login, device authorization, scores, converter download/reparse and fixtures) pass. Ordinary macOS/Windows desktop CI builds/E2E remain valid; no additional native acceptance.
- [ ] **MCP web end-to-end** demonstrates chart list → editor → preview, opens/closes a modal and exports a chart, with pre/post screenshot comparison for sidebar and icons; no visual regressions or inaccessible labels.
- [ ] **MCP backend end-to-end** sends real requests to seeded local Worker `/healthz`, `/graphql` and a D1-backed chart operation; responses are correct after package changes.
- [ ] Codecov patch status is informational and project target is 80%; legacy harness self-tests are gone but real integration tests remain; new tests exercise public APIs rather than private internals.
- [ ] Historical docs deletions are verified-complete only; active HPA-1039 specs, still-needed references and operational runbooks remain. Completed HPA-1037 docs are evaluated against that same rule. Optional M4A backfill script is retained if execution is unverified. Mechanical renames preserve merged #365/#377 behavior and regression tests. No SvelteKit 3/Vite 8 upgrade is included (HPA-1261).
- [ ] All evidence is posted on **this PR** and required CI passes after marking the *same* PR ready; no second PR and no human approval/test requirement.

**Planning note:** None of these tests or E2E checks is claimed as executed by this documentation-only draft.
