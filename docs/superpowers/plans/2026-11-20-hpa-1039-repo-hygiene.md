# HPA-1039 — Repository hygiene: stacked implementation plan

**Status:** Implemented as a four-PR stacked series. The grouped implementation plan below is authoritative for technical scope; the PR stack is authoritative for review and merge order.  
**Linear:** https://linear.app/cwchanap/issue/HPA-1039/dtxwebmaintenance-repo-hygiene-shared-packages-from-source-ci-type  
**Design:** [2026-11-20-hpa-1039-repo-hygiene-design.md](../specs/2026-11-20-hpa-1039-repo-hygiene-design.md)  
**Inspected main:** `75c6d132becf5593c7ce1ab37a338ee84ef6b9ce` (2026-12-02 Vancouver; 111 commits after `3c11a9b`, 216 after `59edbe8`). #364, #365 and #377 are merged. HPA-1037 is Done. Rebase/inspect again before implementation.  
**Dependencies:** None. HPA-1037 is Done; HPA-1039 is the remaining unfinished prerequisite for HPA-1042. [HPA-1261](https://linear.app/cwchanap/issue/HPA-1261) (SvelteKit 3 / Vite 8) is related but separate and not a blocker.  
**PR strategy:** Four stacked PRs preserving five coherent implementation groups: part 1 combines (1) source exports + UI fold-in and (2) CI gate/scope because source-only common cannot pass the old shared-build workflow; part 2 is (3) dead runtime paths, auth seed and access probes; part 3 is (4) coverage/harness; part 4 is (5) mechanical cleanup plus acceptance evidence. No transitional UI build. No art/SFX work.

## Baseline and guardrails

- Main contains merged #364/#365/#377 and their typed Button/Modal props, matcher setup, MIDI/SET.def/R2, grouped undo/cut and right-click dirty-state regression tests. Preserve behavior. HPA-1037 is Done; retain active references and regression tests. The four Turbo self-build overrides exist on main and must be removed.
- HPA-1261 owns the Kit 3/Vite 8/adapter migration. Stay on the current Svelte 5 / Kit 2 / Tailwind 4 / Vite 6 stack. Use the current main lockfile with Bun 1.3.9; no unrelated upgrades.
- Rebase this same draft on latest main before implementation. At review time it was 216 commits behind. Search removal targets across runtime code, tests, scripts, fixtures and CI. Do not size type-fix work from the historical dist-based diagnostics.
- Use a disposable checkout for local seeded E2E and type-error probes: `packages/e2e-web/setup/prepare-stack.ts` deletes local `.wrangler/state`. Never seed the developer or production database.
- Retain the operational `backfill-bgm-m4a.ts` script, test and command; deletion requires separately verified completion and scope approval.

## Commit 1 — Source exports and UI fold-in

1. Set `@dtx/common` package `exports` to the design's six plain strings: `.` → `./src/lib/index.ts`, `./components` → `./src/lib/components.ts`, `./game` → `./src/lib/game.ts`, `./audio` → `./src/lib/audio.ts`, `./encoding` → `./src/lib/encoding.ts`, `./services/fileManager` → `./src/lib/services/fileManager.ts`. Keep separate audio/encoding boundaries and current public MIDI/chart/timing APIs. Remove top-level `svelte`, `types`, `files` dist metadata, `build`, `prepack`, `@sveltejs/package`, `publint` and `scripts/fix-extensions.js`. Keep `@sveltejs/kit`, `@sveltejs/adapter-auto`, SvelteKit config, `svelte-kit sync`, Vitest plugin and current dev/preview scripts: common's generated tsconfig/check/tests depend on them.
2. Keep existing static/dynamic FileManager imports and module mocks in the editor, `webFileProvider.ts`, `workspaceService.ts` and web tests via the explicit subpath. Move `IFileProvider` import in `webFileProvider.ts` to root. Replace `workspaceService.test.ts`'s `@dtx/common/audio/reference` import with real root `normalizeAudioReference` via partial actual mock. Audit remaining deep imports. Remove non-mock common resolution aliases in common/web/desktop Vite/Vitest/SvelteKit/TS, API `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, and E2E-web `tsconfig.json`. Retain application-local aliases, environment aliases and deliberate mocks. Keep E2E's declared common dependency; no wildcard exports or production aliases.
3. Explicit config corrections: add `/@dtx\/common/` to `packages/dtx-desktop/vitest.config.ts` `server.deps.inline` for raw workspace TS/Svelte; add `'**/.svelte-kit/**'` to `packages/dtx-web/vitest.config.ts` `test.exclude` (not just coverage exclusions). In desktop `tsconfig.web.json`, remove `composite: true`, set `noEmit: true`, remove UI-package include/exclude/path entries, and retain renderer-only include/exclude and local paths. Replace desktop root `tsconfig.json`'s `files: []`/project references with `{ "extends": "./tsconfig.web.json" }`. Do not add common source globs to desktop's loose-check project.
4. Move current Button/Modal and useful component tests into `packages/common/src/lib/components/`, export both via `components.ts`. Preserve #364's typed props, optional Modal `open`, matcher setup, portal/Escape/confirm and Button class order/variant behavior. Replace Button `clsx(...)` with native Svelte 5 class arrays; no `clsx` dependency in common. Keep moved Modal's existing close SVG (outside web icon migration). Switch all UI imports to named exports from `@dtx/common/components`, specifically desktop `VersionsModal.svelte`'s default deep import and web `ScoreList.svelte`/`ChartListTableItem.svelte`'s root Button imports. Consolidate `ChartListTableItem.test.ts`'s two entry-point mocks. Remove `ChartListItem.test.ts`'s disk-read Modal source assertion; add a real portal test to moved `Modal.test.ts`: render open Modal in a wrapper/container and assert dialog belongs to `document.body` and is not contained by the wrapper. Retarget/narrow desktop's common component mock (currently lacks Button/Modal), drop the old deep Modal alias, and use real components for the moved interaction tests.
5. Delete unused LanguageDropdown/`cn`, entire UI workspace, package declarations/dependencies, old UI-only aliases/mocks/TS includes, workspace entry, ESLint globs and `dtx-web.code-workspace` folder entry. Recheck remaining usage; no broad deletion of existing coverage. Align common's `@lucide/svelte` peer range to consumers' current `^1.82.0`; verify common's icon imports. Update both clients' Tailwind source scans: web `packages/dtx-web/src/app.css` → `@source '../../common/src/lib';`; desktop `packages/dtx-desktop/src/renderer/src/assets/base.css` → `@source '../../../../../common/src/lib';`. Verify real generated styles for the moved components.
6. Add `"transit": { "dependsOn": ["^transit"] }` to `turbo.json` with no package script; make `check`, `test`, `test:coverage` depend on `transit` and retain coverage outputs. Remove `^build` from the test tasks and all four common/UI #377 self-build overrides. Preserve real application build ordering and type generation. Regenerate lockfile with pinned Bun, check frozen install. Remove workflow/shared-build consumers in Commit 2; do not introduce a temporary UI build phase.
7. **Immediate checkpoint:** without common dist, run `bunx turbo run check --continue=always`, desktop's existing direct `bun run --filter=dtx-desktop typecheck` (renamed in Commit 2), and `bun run test`. Run `bun run --filter=dtx-e2e-web playwright test --list` and a real converter spec, e.g. `bun run --filter=dtx-e2e-web playwright test dtx-to-midi.spec.ts`, on the seeded disposable stack. This verifies actual Node/Playwright raw TS loading, not just TypeScript. If Playwright's loader rejects workspace TS or extensionless imports, restore **only** its existing exact `@dtx/common` mapping in `packages/e2e-web/tsconfig.json`, record evidence and repeat listing/spec. No compiled common fallback, production aliases or extra wildcard exports. Fix residual source-layout diagnostics now; preserve existing API Worker ExecutionContext contract unless reproduced otherwise. Verify web/desktop renderer builds and API Worker bundle without common dist. No suppressed diagnostics or broad test exclusions.

**Exit:** source-only exports, moved UI, direct resolution in production, current checks/unit tests, Playwright discovery and MIDI runtime verified before moving on.

## Commit 2 — CI type gate and scope accuracy

1. Rename desktop `typecheck` to `check` (same command `svelte-check --tsconfig ./tsconfig.web.json`), delete redundant `svelte-check` script, update `build`/`build:debug`, live callers and `CLAUDE.md`. No compatibility aliases. Root `bun run check` runs all four production packages and existing E2E/infrastructure checks.
2. In `lint-and-format.yml`, remove `Generate SvelteKit types` (a full Vite build), `Build packages`, and the separate E2E/infrastructure typecheck step. Under the existing `run_expensive` condition, run `gen-schema` → `lint:codegen` → root `bun run check`; preserve schema/client/desktop GraphQL verification, existing lint and Prettier. Web/common check scripts already sync types. In `unit-test.yml`, keep explicit web `svelte-kit sync --mode types-only` before Vitest, remove shared build. Remove obsolete shared builds/UI path filters from `e2e-test.yml`, `desktop-e2e-test.yml`, `desktop-build-deploy.yml` and any other live scripts/workflows. Preserve actual application/native build lanes.
3. Remove UI package allowlist/unit-classification entries in `.github/scripts/ci-affected-scope.sh` and the UI item in `.github/scripts/fixtures/turbo-tsconfig.json` (count 7→6); update remaining fixtures/tests. Add `eslint.config.js`, `__mocks__/**`, `.github/workflows/lint-and-format.yml`, `.github/workflows/unit-test.yml`, and `.github/scripts/ci-affected-scope.sh` to Turbo `globalDependencies`. Verify real `turbo ls --affected` for mock-only and workflow-only changes. If package selection misses these paths, add a small explicit root-path match in the existing lint/unit detector that returns true. Add regression cases for these changes; preserve docs-only skip, uncertain-detector full-check fallback and CodeQL-specific logic. Do not claim the gate covers root changes without proof.
4. Verify `bun run check` runs all four production package checks. In disposable checkout introduce one controlled desktop type error, confirm exact root check fails, revert and confirm green. Run `.github/scripts/ci-affected-scope.test.sh`. No intentional errors committed. Ensure no stale UI build references remain in live tooling.

**Exit:** all production and existing E2E/infrastructure checks are gated; workflow/mock-only changes cannot silently skip relevant checks or unit suites.

## Commit 3 — Dead runtime paths, auth seed and access probes

1. Delete `/game` route/tests, both expanded/collapsed Play Game links, common `game/scenes/MainMenu.ts`/test and `game.ts` export. Update `game/main.ts` (not `main.svelte`) to `[Preloader, Editor, Preview]`, make `Preload.ts` start `Editor.key` on completion. Delete `store.activeScene` and its web/desktop writes; desktop `DesktopEditor.svelte` registers `[Preloader, Editor, DesktopPreview]`. Update `Preload.test.ts`, `DesktopEditor.test.ts`, web editor store mocks/tests and `packages/dtx-web/src/routes/(app)/layout.svelte.test.ts` to assert direct startup and no Play Game in either sidebar state. Preserve editor-ready and preview transitions. Remove `/game` from production/pre-prod probe lists in `packages/infrastructure/scripts/verify-access.sh` and matching mock URLs/expected probe sets in `verify-access.test.sh`. Keep all other Access policies/checks and run `bun run --filter=@dtx/infrastructure test`. Existing desktop E2E covers startup; no native changes.
2. Remove no-op `autoSaveChart`, `autoLoadChart`, `debouncedAutoSave`, timer and teardown in `Editor.ts`. Remove cast/typeof guard and misleading autosave comment in web `refreshSoundLibraryLinks`; preserve chip update/result modal. Make `handleNoteImport` synchronous by removing the only await, async modifier and unused `isSceneActive` guard/flag/assignments. Keep error reporting, store sync, restart sequence, explicit dirty resets, `isInitializing`, #377 dirty marking/grouped undo/cut and actual save/export. Delete `clearTempStorage` after confirming no runtime callers. Delete dead `$lib/services/tempChartStorage` mock in `Editor.test.ts` and tests that only exercise removed timer/await internals; retain observable import/refresh/delete/cut/undo/preview/export regressions.
3. Decouple `packages/e2e-web/setup/seed-better-auth-user.ts` from `dtx-api/auth-migration`. Generate only current Better Auth `user` and credential `account` INSERTs; use `hashPassword` from `better-auth/crypto`, direct E2E devDependency matching API version, SQL-safe escaping, existing verified email and ms timestamps, `TEST_USER_ID`, account ID and ownership relationships. Then delete Supabase migration script/test/fixtures, `./auth-migration` export and `auth:migrate`; drop E2E `dtx-api` dependency only if unused. Preserve Better Auth runtime/schema/migrations. Run configured-auth lifecycle/device authorization/score specs against local seeded Worker.
4. Delete confirmed-unused common `utils/path.ts`, web `constant.ts` (also remove its stale coverage exclude), root `__mocks__/winston.ts`/`node-fetch.ts`; check remaining usage. Keep operational M4A backfill and its test/command.

**Exit:** both editors work without MainMenu/selector/timer or obsolete access probes, and seeded real auth and API data remain correct.

## Commit 4 — Coverage and harness cleanup

1. In `codecov.yml`, set patch `informational: true` and project target `80%`; retain other reporting. Do not invent a branch-protection gate.
2. Remove six `packages/e2e-desktop/**/*.test.mjs` harness self-tests, dedicated `scripts/run-harness-tests.mjs` and `test:harness` script/workflow calls. Keep actual WDIO/Tauri integration, relaunch/crash recovery, native types and fixture verification. Confirm existing real E2E build/run remains functional.

**Exit:** coverage policy matches ticket, no dead harness runner, real E2E preserved.

## Commit 5 — Mechanical hygiene

1. Confirm and remove unused root `@wdio/native-utils` + override/`@types/eslint`; web `@iconify/svelte`, `tslib`, `vite-tsconfig-paths`; desktop JS plugin-dialog/opener/updater packages only if there are no imports. Keep native Rust plugins. Remove packaging/UI-only dependencies that no longer have consumers. Regenerate lockfile; frozen install, no unrelated upgrade.
2. Query Linear issue statuses once; delete completed/canceled historical `docs/superpowers/**` and `docs/plans/**` plus obsolete May requirements doc. Keep active/unmapped docs, runbooks and necessary references (HPA-1037 eligible if not needed by HPA-1042). Repair dangling active links, retain this spec/plan while open; git is archive. Remove `.cursor/` leftovers and update `CLAUDE.md` (8→7 packages, source-only commands, scene list, mocks, public API testing rule). Preserve `AGENTS.md` symlink. Do not mass-delete tests.
3. Rename `Mesaure`/`Offest` mechanically in source/tests against merged #365/#377. No serialized DTX format or native/schema change. Preserve all behavioral regression tests.
4. Replace equivalent web inline SVG icons with already-installed Lucide components, preserving labels, sizing/stroke, layout and recognizable semantics. Retain genuinely bespoke graphics and note exceptions. The moved shared Modal's close SVG remains unchanged. No new art or icon abstraction.

**Exit:** clean lockfile/usage search, completed-doc cleanup, readable current guidance and visual identity preserved.

## Verification and end-to-end acceptance (stacked series)

Use pinned Bun 1.3.9, no common dist, and isolated seeded web/Worker checkout. Configure E2E auth credentials to prevent silently skipped authenticated projects. Run:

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

**Persistent regression checks:** reuse `auth-lifecycle.spec.ts` (already verifies real Worker CRUD and the delete Modal). After authenticated chart-list hydration, assert no Play Game link in expanded and collapsed states, restoring state for the rest of the test. Before the existing destructive confirmation, focus the dialog or child, press Escape, assert closed and chart still present, reopen and complete the existing test. Use stable accessible toggle name if needed. Keep existing auth/score/editor/preview/MIDI/fixture and desktop E2E; extend existing editor tests only for missing public direct-start, refresh, dirty state/undo and preview/export regressions.

**One focused MCP acceptance session (UI + backend):** reuse the running seeded web/Worker environment. Authenticate and verify a real D1-backed GraphQL chart response via MCP browser network or MCP HTTP, then open chart-list/modal and editor/preview via MCP. Capture representative screenshots of affected UI, visually check icons, Tailwind styling, sidebar, alignment and clipping (no Linear mockup). Record actual network and screenshot evidence in this PR. No separate pre/post baseline capture, automated pixel diff, readiness-only probes, second full E2E suite or human sign-off. Ordinary macOS/Windows build/E2E CI must pass for direct Editor startup; no additional native acceptance because no platform-specific implementation changed.

**Acceptance checklist**

- [ ] Combined source/UI change: clean install without common dist, all six exports, root checks/unit tests/coverage, actual web/API/desktop renderer builds, Playwright discovery and real MIDI converter spec. Only evidence-backed exact Playwright test-only alias may remain; no production common aliases, UI workspace/builds or self-build overrides.
- [ ] CI checks all four production packages and existing E2E/infrastructure checks; desktop negative probe, affected-scope tests and mock/workflow-only checks prove enforcement. No duplicate SvelteKit build.
- [ ] Both editors start directly, no MainMenu/activeScene/Play Game/no-op autosave; existing infrastructure tests pass with retired `/game` probes removed. Public dirty-state/undo, refresh, preview and save/export behavior intact.
- [ ] Existing authenticated Playwright suite, including sidebar absence and Escape dismissal additions, chart/score/auth and MIDI download/reparse; fixtures verified. Ordinary desktop CI build/E2E and existing unit suites pass.
- [ ] Focused MCP-driven web + backend E2E demonstrates real seeded D1-backed Worker response and editor/modal UI. Representative screenshot visual check confirms styles/icons/navigation without regressions; no manual approval.
- [ ] Patch Codecov informational, project 80%; obsolete harness tests/runner and confirmed dead dependencies removed, real E2E retained. Completed docs purge preserves active references and runbooks; M4A backfill retained. No HPA-1261 major framework upgrade.
- [ ] Record evidence and mark the final PR ready when implementation and local/MCP verification are complete. Check exact-head CI (lint/unit/web/desktop E2E skip drafts) and address findings on the appropriate branch in the stack.

**Planning note:** the original docs-only review ran no implementation code or tests; verification evidence is recorded in the stacked PRs.
