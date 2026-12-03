# HPA-1039 — Repository hygiene: single-PR implementation plan

**Status:** Design/plan draft only. Perform the implementation, tests, MCP acceptance and review fixes on **this same PR**; do not open a second implementation PR.  
**Linear:** https://linear.app/cwchanap/issue/HPA-1039/dtxwebmaintenance-repo-hygiene-shared-packages-from-source-ci-type  
**Design:** [2026-11-20-hpa-1039-repo-hygiene-design.md](../specs/2026-11-20-hpa-1039-repo-hygiene-design.md)  
**Inspected main:** `75c6d132becf5593c7ce1ab37a338ee84ef6b9ce` (2026-12-02 Vancouver; 111 commits after `3c11a9b`, 216 after `59edbe8`). #364, #365 and #377 are merged. HPA-1037 is Done. Rebase/inspect again before implementation.  
**Dependencies:** None. HPA-1037 is Done; HPA-1039 is the remaining unfinished prerequisite for HPA-1042. [HPA-1261](https://linear.app/cwchanap/issue/HPA-1261) (SvelteKit 3 / Vite 8) is related but separate and not a blocker.  
**PR strategy:** One PR/branch, coherent buildable commits where feasible: source exports/aliases/Tailwind/transit → UI fold-in → CI gate → dead code → dependencies/docs/rename/icons → coverage/harness. Combine the first two phases if the transitional UI package would prevent a passing intermediate commit. No art/SFX work.

## Baseline changes since original planning

- Core HPA-1039 work remains outstanding: dist package exports, two UI components in a separate workspace, missing desktop `check` task/production CI type gate, no-op autosave, Play Game links, 90% Codecov statuses, and harness test runner all still exist.
- HPA-1037 is Done. Both #364 and #377 are merged. Preserve the current typed Button/Modal props (optional `open`), jest-dom `/vitest` setup/stub fixes, web `svelte-kit sync --mode types-only` check scripts, note-group/undo/cut and right-click dirty tracking, MIDI re-hit behavior, and expanded R2 exact-match/fallback regressions. The four Turbo self-build overrides are confirmed present on main; remove them as part of the migration. No related open PR needs coordination.
- HPA-1261 now owns the coordinated SvelteKit 3 / Vite 8 and adapter upgrade. Keep #366 on the checked-in Svelte 5 / Kit 2 / Tailwind 4 / Vite 6 stack; do not roll major upgrades or native dependency changes into the hygiene work. Use the current lockfile rather than the November snapshot.
- Three additional concrete consumer surfaces must migrate with common exports: web and desktop Tailwind source scans, web E2E direct common imports and TS path, and Wrangler root/encoding aliases. Also replace the E2E login seed's live import from the obsolete Supabase migration module before deletion.
- Run seeded browser/Worker tests only in a disposable checkout: `prepare-stack.ts` deletes local `.wrangler/state` recursively. Do not run against developer state or production.

## Proposed work and targeted files

| Phase | Files/areas | Observable exit condition |
| --- | --- | --- |
| A. Workspace exports | `packages/common/package.json`, `packages/common/src/lib/{index,components,game,audio,encoding}.ts`, `services/fileManager.ts`, `scripts/fix-extensions.js`, common consumer aliases, both clients' CSS, `turbo.json`, root manifests/lockfile | Six explicit source exports, one resolution mechanism and dependency-aware caching without common dist |
| B. UI package merge | `packages/ui-components/**`, `packages/common/src/lib/components/{Button,Modal}.svelte`, `components.ts`, all UI imports and tests/mocks | Same components rendered through `@dtx/common/components`; old package fully gone |
| C. Config/CI gates | Web/desktop Vite, Vitest, Svelte and TS config and Tailwind CSS; API TS/Vitest/Wrangler; web E2E TS config, `.github/workflows/{lint-and-format,unit-test,e2e-test,desktop-e2e-test,desktop-build-deploy}.yml` plus other scripts referring to old builds; `.github/scripts/ci-affected-scope.{sh,test.sh}` | `bun run check` genuinely gates all four production packages, including desktop |
| D. Dead code | Web `/game` and `(app)/+layout.svelte`; common `game/main.ts`, `game/Preload.ts`, `game.ts`, `store.ts`, `MainMenu.ts`, `Editor.ts`; web editor `+page.svelte`; desktop `DesktopEditor.svelte`; corresponding tests and E2E auth seed | Both editors start directly, no obsolete scene/store/no-op save, authenticated test fixture still works |
| E. Dependencies/UX/docs | Root/web/desktop/API `package.json`, `bun.lock`, `CLAUDE.md`, `.cursor/`, finished plans/specs, web inline SVG sites, misspelled symbols | Clean dependency graph, current instructions, visually consistent icons |
| F. Test policy | `codecov.yml`, `packages/e2e-desktop/**/*.test.mjs`, e2e-desktop `package.json`, CI, `CLAUDE.md` | Informational patch coverage, 80% project target, integration tests stay |

## Task 0 — Rebase and constrain the diff

1. Rebase the existing #366 branch on latest `main` (216 commits behind at the last review). Preserve merged #364/#365/#377 and current regression tests. Do not size the type-fix work from the dist-based baseline: collect fresh diagnostics immediately after the source-export change in Task 1, before UI/cleanup work. No chart-format redesign or framework upgrade.
2. Search every deletion target with `rg` (both source and CI/scripts), and capture short before-state screenshots of the web expanded/collapsed nav and a Button/Modal/editor icon. The Linear issue has no mockup.
3. Retain the operational `backfill-bgm-m4a.ts` script/test and command. No deletion without separately confirmed completion and explicit scope approval.
4. Avoid broad dependency refreshes and unrelated refactors. Lockfile updates use Bun 1.3.9. Create an isolated disposable worktree for clean-install/negative type probes and seeded Playwright/MCP Worker runs; the existing E2E setup clears local `.wrangler/state`.

**Exit:** one scope checklist, baseline screenshots and no duplicated pending PR fixes.

## Task 1 — Convert common to workspace source exports

1. Replace `@dtx/common` exports with the exact six plain string mappings in the design: root `./src/lib/index.ts`, `./components` → `./src/lib/components.ts`, `./game` → `./src/lib/game.ts`, `./audio` → `./src/lib/audio.ts`, `./encoding` → `./src/lib/encoding.ts`, and `./services/fileManager` → `./src/lib/services/fileManager.ts`. Remove top-level `svelte`, `types` and `files` dist metadata. Keep audio/encoding separated for browser/Worker safety and preserve all existing public chart/MIDI/timing APIs. No wildcard or conditional export matrix.
2. Remove common's `build`, `prepack`, publint and `fix-extensions.js` scripts and dependencies that no longer have a consumer; retain the existing source Svelte checks and Vitest. If a package/dev entry is still used for local development, leave it alone.
3. Keep existing `@dtx/common/services/fileManager` static/dynamic imports and global mocks in the web editor, `webFileProvider.ts`, `workspaceService.ts`, and web tests; the new explicit subpath resolves all of them. Change `webFileProvider.ts` to import `IFileProvider` from `@dtx/common`; change `workspaceService.test.ts`'s undeclared audio/reference import to the real root `normalizeAudioReference` in a partial actual mock. Audit all remaining deep imports with `rg`. Delete every non-mock common resolution alias in common/web/desktop Vite/Vitest/SvelteKit/TS configs, API `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, and E2E-web `tsconfig.json`. Keep `@`/`$lib`, environment and deliberate test mocks. Keep E2E's declared common dependency. Resolve failures at public entry points rather than keeping production prefix aliases.
4. Replace web `packages/dtx-web/src/app.css` and desktop `packages/dtx-desktop/src/renderer/src/assets/base.css` `@source .../@dtx/common/dist` directives with the appropriate relative path to `packages/common/src/lib` (respectively `../../common/src/lib` and `../../../../../common/src/lib`). Check generated CSS and the moved Button/Modal classes in actual production-like client builds without common dist.
5. Add `"transit": { "dependsOn": ["^transit"] }` with no package script; set `check`, `test`, `test:coverage` to `"dependsOn": ["transit"]` and retain coverage outputs. This is the documented Turbo source-dependency hash pattern; no `^build` or new cache experiment. Remove common's two #377 self-build overrides immediately and the two UI-specific overrides no later than Task 2; keep only a temporary UI build dependency if necessary for an intermediate commit. Preserve real application build ordering and SvelteKit sync/test exclusions. Final state removes all four self-build overrides and every shared-package build step.
6. **Early diagnostic checkpoint:** after switching common exports and deleting common dist, run `bunx turbo run check --continue=always` and `bun run --filter=dtx-desktop typecheck` (or `check` if already renamed), then identify the actual source-layout errors. The transitional UI package may still need its existing build until Task 2; do not recreate common dist. Resolve actionable typing and resolution errors in the relevant phases; do not replay the old diagnostic inventory or hide errors. Validate fresh-clone test/check and parallel transit tasks without common dist. The source migration and UI fold-in may land as one passing commit if needed.

**Exit:** common source imports resolve in web, desktop, Worker and E2E; the early source-layout diagnostics are recorded and addressed by Task 3, no common build is required, and Worker SSR avoids browser-only initialization.

## Task 2 — Fold UI package and remove alias/mocks

1. Move the current `Button.svelte`/`Modal.svelte` and useful component tests into `packages/common/src/lib/components/`; export both via `components.ts`. Preserve #364's typed props, optional Modal `open`, matcher setup and portal/Escape/confirm behavior. Replace Button's `clsx(...)` call with Svelte 5 native class arrays, retaining class order and variants. Do not add `clsx` to common. Verify Tailwind generates their classes from source.
2. Switch web/desktop imports and mocks to `@dtx/common/components`. The desktop Vitest alias to `__mocks__/@dtx/common/components.ts` currently only exposes the old components: explicitly adapt/narrow it so new Button/Modal consumers do not resolve missing exports. Prefer real components for public interaction tests and preserve deliberate mocks only where needed. Remove obsolete UI package mocks/aliases; no duplicate test framework.
3. Delete unused `cn` and LanguageDropdown (confirmed no external production consumers; recheck usage before removal). Remove the UI workspace, dependencies, old aliases/TS includes, UI-only mocks, workspace entry, self-build overrides, CI path filters/classifications, install hooks and references. Preserve genuine unit and integration coverage of the moved components; delete tests only for removed code.
4. Update `bun.lock` in one frozen-install-safe change. Catch unreferenced `shadcn-svelte`, `tailwind-variants`, `tailwind-merge`, etc. **Only** remove dependencies after a usage check.

**Exit:** no references to `@dtx/ui-components` anywhere in runtime/tooling; web and desktop buttons/modals still function and look the same.

## Task 3 — Make typechecking and CI accurate

1. Rename desktop `typecheck` to `check` (same `svelte-check --tsconfig ./tsconfig.web.json` command), delete duplicate `svelte-check` script, update `build`/`build:debug`, `CLAUDE.md` and any live callers. Root `bun run check` now runs common, web, desktop, API and the existing E2E/infrastructure tasks; no compatibility aliases.
2. In `.github/workflows/lint-and-format.yml`, replace the common build and separate E2E/infrastructure typecheck step with one root `bun run check` behind existing `run_expensive`. Keep #364's web types-only sync and GraphQL schema/client verification order; eliminate the redundant full web build if type-only sync is sufficient. Ensure code/package/lockfile/root toolchain/CI changes trigger the gate and detector uncertainty runs checks rather than skips.
3. In `unit-test.yml`, `e2e-test.yml`, `desktop-e2e-test.yml` and any other workflows/scripts with `bun run --filter=@dtx/common build` or `@dtx/ui-components build`, remove the stale step. Update `desktop-build-deploy.yml` and all workflow `paths` filters as necessary. Keep real web/desktop/API application builds.
4. Update `.github/scripts/ci-affected-scope.sh` package enumeration (remove `@dtx/ui-components`), update its tests, and review root `package.json`, `.cursor/install.sh` and any CI helper. Do not accidentally skip changed common/UI code.
5. Run `check` on a clean checkout; fix current residual production/test errors with meaningful types, not the stale November error inventory. #364's common/web/UI fixes already landed. #377 also removed redundant imported Worker `ExecutionContext` types from upload/download routes; preserve the current global Worker context contract and only change it if the fresh API check reproduces a mismatch. Do not silence diagnostics or exclude tests merely to pass.
6. In the disposable worktree, confirm task output shows each of the four production checks and run one controlled desktop type error through the exact root/CI check command (the newly renamed script must fail it). Revert the probe and confirm green. Existing type-check commands plus affected-scope regression tests cover the other packages; no four separate synthetic-error runs.

**Exit:** all four production packages are gated and code changes cannot bypass type checks; CI script/scope regression tests pass.

## Task 4 — Delete genuinely dead runtime paths

1. Delete `/game` route and its tests, both normal/collapsed Play Game links, common `game/scenes/MainMenu.ts`/test and `game.ts` export. Update `common/src/lib/game/main.ts` (not `main.svelte`) to `[Preloader, Editor, Preview]`; in `Preload.ts`, replace `activeScene || MainMenu.key` with `Editor.key`. Delete `activeScene` from `common/src/lib/store.ts` and writes in the web editor and `DesktopEditor.svelte`; desktop scene array becomes `[Preloader, Editor, DesktopPreview]`. Update `Preload.test.ts`, `DesktopEditor.test.ts` and web editor store mocks/tests to assert direct Editor startup rather than the removed selector. Preserve editor-ready events/preview switches and check actual existing desktop E2E startup; no native implementation change.
2. Remove `autoSaveChart`, `autoLoadChart`, `debouncedAutoSave`, timeout and teardown in `Editor.ts`. Remove the entire cast/typeof guard and misleading autosave comment in the web editor's `refreshSoundLibraryLinks` (keep chip store update/result modal). Make `handleNoteImport` synchronous: remove its only await, async modifier and now-unused `isSceneActive` flag/guard and assignments; keep error reporting, store sync and restart sequence. Delete `clearTempStorage` and its test after confirming no live callers (it only resets dirty state); keep explicit dirty resets at existing reset sites. Preserve `isInitializing`, dirty callbacks, #377 right-click marking, grouped cut/undo, and actual saves. Retire timer/await-only tests but keep or extend observable import/refresh/delete/cut/undo/preview/export regressions; no new private-method tests.
3. After rechecking usage, delete `common/utils/path.ts`, web `constant.ts`, root `__mocks__/winston.ts`/`node-fetch.ts`. Before removing the obsolete Supabase migration, decouple `packages/e2e-web/setup/seed-better-auth-user.ts`: currently it imports `generateAuthMigrationSql` from `dtx-api/auth-migration`. Replace with the minimal current Better Auth user/credential-account SQL fixture using the existing Better Auth `hashPassword` function, SQL-safe quoting, verified email and millisecond timestamps. Retain `TEST_USER_ID`, email/password, credential account ID convention and owner relationships so existing seeded chart/score rows still match. Declare direct test-only Better Auth dependency aligned with API's installed version if needed. Then delete the migration script/test/fixture, API `./auth-migration` export and `auth:migrate`; remove the E2E `dtx-api` workspace dependency only if no remaining imports require it. Keep Better Auth runtime, migrations and schema generation. Run auth lifecycle/device authorization/score specs using configured local credentials so authentication is actually exercised.
4. Keep `backfill-bgm-m4a.ts`, its test and script; no operational deletion on an unverified backfill. Update remaining app/CI/docs references to actual deleted files.

**Exit:** no reachable dead route or placeholder auto-save, while editor and preview still load/save and current auth/API works.

## Task 5 — Dependency/docs/symbol/icon hygiene

1. Confirm and remove root `@wdio/native-utils` + override and `@types/eslint`; web `@iconify/svelte`, `tslib`, `vite-tsconfig-paths`; desktop JS plugin-dialog/opener/updater package declarations **only if there are no JS imports**. Leave Tauri Rust plugin declarations. Regenerate `bun.lock` once and check frozen install; allow no unrelated version bump.
2. Query Linear issue statuses once; delete historical `docs/superpowers/**` and `docs/plans/**` mapped to Done/Canceled tickets plus the obsolete May requirements doc. Keep active/unmapped documents, runbooks and necessary active references (HPA-1037 is Done, so eligible unless HPA-1042 still needs it). Git is the archive. Repair dangling active links; retain this PR's spec/plan until completed. Do not delete regression tests.
3. Refresh `CLAUDE.md` (8→7 package inventory, no build-first instructions, revised E2E/test mocks, latest scene list); `AGENTS.md` is a symlink, so do not duplicate edits. Remove obsolete `.cursor/` bootstrap leftovers and any references to them.
4. Rename `Mesaure`/`Offest` identifiers and references across source/tests in one mechanical pass, against the merged #365/#377 code. There is no requirement to preserve the misspelling for compatibility; keep serialized DTX data formats unchanged.
5. Keep the explicit Linear icon migration scope despite the review's optional deferral suggestion. Convert equivalent web inline SVG icons to installed `@lucide/svelte`; preserve semantic shape/size/stroke, labels and spacing. Retain genuinely bespoke visuals and note exceptions; no new art or icon abstraction.

**Exit:** clean usage search/lockfile, no stale docs/scripts, visual identity stable.

## Task 6 — Coverage and lightweight testing rules

1. In `codecov.yml`, make **patch** `informational: true`, lower **project** target to `80%` and verify actual reports. Keep project coverage visible; do not add another service or invented branch-protection policy.
2. Remove e2e-desktop harness self-test `*.test.mjs` files, the now-unused dedicated `scripts/run-harness-tests.mjs` runner and `test:harness` script/workflow calls, **not** the underlying E2E harness implementation or integration tests. Ensure e2e-desktop's actual `e2e:build`/`e2e:run` still work.
3. Add to `CLAUDE.md`: test behavior through public APIs and avoid private-member assertions. Do not mass-prune old unit suites. Add only targeted tests for moved components, removed navigation and changed visible behavior.

**Exit:** coverage policy matches the ticket; no harness self-test CI; real E2E remains a gate.

## Task 7 — Verify and finish this PR

Run with Bun 1.3.9 on the implementation SHA in a clean disposable checkout; E2E seed resets local Worker state. Configure local auth credentials so authenticated projects cannot silently skip.

```bash
bun install --frozen-lockfile
bun run check
bun run test
bun run test:coverage
bun run --filter=dtx-web build
bun run --filter=dtx-api build
bun run --filter=dtx-desktop build:renderer
bun run fixtures:verify
bun run e2e
.github/scripts/ci-affected-scope.test.sh
bun run lint
bunx prettier --check .
```

**Persistent regression checks:** the existing `auth-lifecycle.spec.ts` already exercises a real delete-confirm Modal (Actions → Delete → dialog → confirm) and real authenticated Worker CRUD. Extend that spec, rather than creating another suite:
- After authenticated `/app/chart` hydration, assert no Play Game link in the expanded and collapsed sidebar. Give the existing toggle a stable accessible name if required; restore its original state for the rest of the test.
- Before the existing destructive confirm, open the Modal, focus its dialog (or an existing dialog child), press Escape, assert closed and chart still present; reopen and finish the existing confirm flow.
- Keep existing auth, score, editor, preview, MIDI and fixture specs. Extend existing editor tests/spec only for missing direct-start and changed public behavior (sound-library refresh, dirty state, delete/cut/undo → preview, export). Do not duplicate covered tests or re-add the desktop harness self-tests.

**One MCP end-to-end acceptance session (UI and backend):** reuse the seeded running web/Worker stack. Authenticate, open the chart list and verify a real D1-backed GraphQL chart response (capture response evidence through MCP browser network or MCP HTTP); exercise editor startup/preview and the moved Modal. Capture screenshot evidence of sidebar states and editor/modal, comparing to the pre-change layout (no Linear mockup); check icons, Tailwind styling, alignment, no clipping. Reuse this session rather than separately repeating the full Playwright suite or readiness-only `/healthz`/`__typename` probes. Existing persistent Playwright tests are the broader backend/UI regression coverage. Record actual network and visual evidence in the same PR; no human sign-off. Ordinary desktop macOS/Windows CI builds and E2E must pass and cover the direct Editor startup change; no extra native acceptance because no OS-specific behavior changed.

Mark the **same PR** ready for review once implementation and local/MCP checks are done, since lint/unit/web E2E/desktop E2E jobs skip drafts. Verify exact-head CI, review findings and address on the same branch. No second implementation PR.

## End-to-end acceptance checklist

- [ ] Clean checkout without common dist resolves all six exports, builds web/API/desktop, and passes root checks/tests/coverage/lint/format; no production common aliases or obsolete UI workspace/build steps; dependency-aware transit tasks configured.
- [ ] CI root check includes all four production packages plus existing E2E/infrastructure checks, one deliberate desktop probe proves failure propagation and affected-scope tests pass.
- [ ] Both editors start directly after preload; no MainMenu, activeScene, Play Game links or no-op autosave call/timer. Sound refresh, dirty-state/undo, real save/export and preview behavior remain correct.
- [ ] Existing Playwright suite (auth enabled), including new sidebar absence/Escape checks, seeded auth/score/chart operations, MIDI download/reparse and fixture verification, passes. Ordinary desktop CI build/E2E and common/web/desktop/API unit tests pass.
- [ ] One MCP-driven seeded web session verifies a real D1-backed Worker response plus editor/preview and modal UI; automated screenshot parity against baseline confirms styling/icons/navigation without regressions. This is the UI and backend E2E acceptance, not a manual approval or a second full suite.
- [ ] Patch Codecov informational, project 80%; unused harness tests/runner and dead code removed, public regression tests retained. Completed docs cleanup preserves active references; operational M4A backfill retained; no framework upgrade (HPA-1261).
- [ ] Evidence recorded on this same PR and CI passes after it is marked ready for review.

**Planning note:** no implementation tests or MCP acceptance have run on this docs-only draft.
