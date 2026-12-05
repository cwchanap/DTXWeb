# HPA-1045 — Implementation plan

**Design:** [Drizzle-only API and persisted R2 catalog](../specs/2026-12-05-hpa-1045-api-drizzle-r2-inventory-design.md)  
**Linear:** [HPA-1045](https://linear.app/cwchanap/issue/HPA-1045/dtxwebrefactor-api-drizzle-only-data-layer-and-stored-r2-keys)  
**Delivery:** One draft PR, including all implementation, tests, migration tooling and evidence. The design defines behavior; this document sequences work. All checkboxes are future implementation tasks.

## 0. Baseline and feasibility checks

- [ ] Rebase on latest main. Review #388/#389 merge status; retain their package, CI and fixture changes, but do not absorb their scope. Confirm the pinned baseline findings still apply.
- [ ] Run existing API tests/check, schema generation and relevant web E2E in a disposable checkout. Capture baseline screenshots via browser MCP using the seeded chart list and preview fixtures (same viewport, account, chart IDs and theme for after screenshots). Note existing failures rather than weakening gates.
- [ ] Enumerate production importers of db/types.ts, all raw prepare/batch statements, all R2 write paths and current GraphQL operations selecting catalog fields. Verify native upload concurrency and write ordering; verify generated BGM put and cached paths, direct scripts and test seeds.
- [ ] Prove Drizzle D1 insert-select/conflict update + returning + typed batch on real Miniflare for score replacement and visibility at write time; prove guarded Drive mutation predicates and conditional update semantics. If builder requires an SQLite-specific projection, use typed Drizzle sql expressions, not a second raw query layer. Prove baseline snapshot/numbered migration generation against current drizzle-kit version and the existing test migration parser. If any capability cannot preserve behavior, revise this spec in this PR before proceeding rather than silently weakening it.

## 1. Convert existing database layer (no catalog behavior change)

**Files:** `packages/dtx-api/src/db/{schema,queries,types}.ts`, query tests, `schema/{simfile,score,builder,user}.ts`, context, services and REST handlers importing row types; inspect actual imports.

- [ ] Align existing Drizzle schema with migrated D1 DDL. Expand createDrizzleDb schema to score tables. Introduce inferred row/insert types and appropriate update/input projections. Convert existing select aliases and consumers to camelCase; remove duplicate snake_case types and mapping function once no importers remain.
- [ ] Migrate reads first: owner/visibility, single/list/search simfiles and chart/score joins, next display ID, profiles, batched score lookups. Preserve count, visibility, empty cases, sort/paging, escaping and D1 bind limits.
- [ ] Migrate writes: createSimfile, updateSimfile, updateSimfileDriveFile, createDtxFiles, profile upsert and delete. Keep guarded Drive compare/update in one conditional mutation. Remove old partial-schema table probe, retain dependent deletes in one typed D1 batch and missing-row semantics.
- [ ] Migrate upsertChartScoreAndReplaceScores last. Preserve atomic visibility-gated aggregate upsert + child delete + insert using typed D1 batch and execution-time subqueries. Preserve id/createdAt, boolean/null semantics and recent/best score ordering. Extend existing real-D1 tests only where new implementation semantics require them; keep HPA-193 repeated replacement and owner/nonowner cases.
- [ ] Update mocks to exercise results/behavior rather than raw bind ordering, prefer actual D1 integration where SQL semantics matter. Confirm no raw prepare calls or handwritten mirrored DB types remain in application query module. Run API test/check and gen-schema; no schema diff.

## 2. Baseline generated migrations and add inventory

**Files:** `packages/dtx-api/src/db/schema.ts`, `d1-migrations/`, new app-only drizzle-kit config/metadata directory and generation/check script, API package scripts, existing migration tests/fixture setup.

- [ ] Generate initial app-only snapshot from reconciled pre-change schema; keep baseline SQL out of Wrangler migrations. Keep auth config and historical migrations untouched.
- [ ] Add simfile_objects and nullable chart/preview keys from design. Add revision only if concurrency cannot be proven serial. Generate first additive SQL using drizzle-kit, publish under next numbered migration, and commit metadata. Verify no redundant CREATE TABLEs/rebuilds, deterministic regeneration and no-op diff.
- [ ] Test fresh full migration stack, upgrade from current seeded DB with scores/Drive links and auth rows, constraints and deletion order. Update fixture migration numbering checks to include the generated migration.
- [ ] Add typed inventory queries: upsert exact object, list by simfile IDs, replace inventory for backfill, map chart keys and preview using chart IDs, delete inventory with simfile. Keep object ownership and exact key constraints; test two songs with identical basenames, empty inventory, key overwrite and key removal.

## 3. Catalog writer and one-off backfill

**Files:** `services/r2Enrichment.ts`, `lib/r2Files.ts`, `services/uploads.ts`, `rest/upload.ts`, `services/bgmM4aGeneration.ts`, `workflows/generateBgmM4a.ts`, create/delete simfile path, `scripts/cli.py`, new bounded backfill CLI in `src/scripts/`, related API tests.

- [ ] Freeze legacy discovery output as test oracle before deleting wrappers. Extract matcher to accept already enumerated object metadata and a narrow known-key reader; preserve label/level/SET.DEF/case/nested/duplicate/missing rules from #365/#377. Ensure persisted results are keyed by chart ID, not row label. Compare legacy and extracted results before reducing any legacy heuristics.
- [ ] Implement one inventory writer and mapping refresh. Successful uploads upsert actual R2 returned identity and synchronously persist preview/chart assignments before success. Use exact sanitized key; update metadata for overwrite, including size/timestamp. Handle incremental ordering and chart-row creation; ordinary samples skip matching. Verify failed put does not record objects; failed D1 write returns non-success and same-key retry repairs.
- [ ] If concurrent uploads are supported, implement the design's revision-guarded batch with bounded retry. Exercise two overlapping matching writes and a same-key overwrite in real D1 tests, including slow completion; stale mapping must not overwrite newer revision. If serial guarantee is demonstrated, record evidence and omit extra mechanism.
- [ ] Integrate generated bgm.m4a put/cached path into the inventory; keep transcode/cache purge behavior. Delete simfile inventory in existing dependent D1 cleanup. Inventory fixtures include preview-only, generated derivative, missing charts, files removed, nested names and direct seed bypass.
- [ ] Implement explicit-environment CLI with dry-run as default, optional IDs, bounded pagination, apply and verify. Reuse matcher and safe D1/R2 adapter; no public admin service. Ensure exact same bucket/database env, include unpublished simfiles, log counts/missing/ambiguity without tokens, return nonzero on incomplete/errors. Apply in quiesced environment and make rerun idempotent (replacing inventory, clearing stale associations). Test dry-run no writes, apply, repeated apply, overwrite/remove, interrupted rerun and pre-existing missing rows.
- [ ] Document direct catalog upload policy: use authenticated API; for exceptional direct R2 changes run per-song repair. Retain CLI for noncatalog assets. Update local seed setup to populate inventory (prefer shared backfill logic or small explicit deterministic fixture SQL); do not rely on discovery fallback. Add pre-prod/production migration/backfill/deploy/rollback commands and verification reports in implementation PR.

## 4. Switch GraphQL to D1 and replace request caches

**Files:** `schema/simfile.ts`, `schema/builder.ts`, `context.ts`, `db/queries.ts`, API package manifest/lockfile, API GraphQL tests.

- [ ] Add a Pothos dataloader plugin release compatible with installed Pothos core; verify frozen install. Load scores with existing batched DB query in exact key order, user-scoped; load inventory by simfile ID, reuse for files/hasUploadedFiles and size lookup if needed.
- [ ] Resolve chart URL from exact stored key, size from inventory, encoding unchanged; preserve missing chart error/null semantics. Resolve preview from explicit DB value or stored key. Keep external URL behavior and auth scope cache.
- [ ] Remove per-request catalog/files/uploaded/score caches and selection walkers; simplify connection data resolver. Clear/prime after mutation within same operation, or use authoritative fresh values. Remove legacy read-only discovery functions, probes/cache and dead tests after moving matching cases to writer/backfill tests. Retain explicit ZIP/download/delete/transcode listing.
- [ ] Verify full selection and alias/fragment selections against actual GraphQL engine, multiple users and repeat operations; instrument R2 list calls and D1 query counts. Single and list reads (including every catalog field) must issue zero list calls. Verify batched score and object lookups and no cross-user cache leakage. Ensure GraphQL SDL unchanged; run API gen-schema and web codegen check.

## 5. Automated end-to-end and rollout gates

Use disposable checkout/local D1/R2; E2E prepare-stack resets local Worker state. No production writes from tests. Existing test suites are not evidence of new acceptance until run.

| Gate | Evidence / expected outcome |
| --- | --- |
| API / real D1 | `bun run --filter=dtx-api test` and `check`, including query integration, migration, backfill, R2 writer and GraphQL tests. Fresh/upgrade migration and one atomic score batch verified. |
| Backend E2E | Against running local API Worker with real local D1/R2 via MCP (browser/network or API tool), create published/unpublished songs, upload preview/chart/SET.DEF/sample, replace file, read single/list with full selection, verify actual R2 key/metadata, scores and existing Drive URL, deny nonowner, delete and verify no orphan metadata/objects. Run derivative writer integration with local R2 and mock transcoder only if necessary; pre-prod verifies actual workflow. Assert zero R2 list calls during GraphQL reads with instrumented real binding wrapper, not a mock GraphQL endpoint. Verify ZIP download and exact file fetch. |
| Web E2E | `bun run e2e:web` on disposable stack (Playwright starts/seeds servers). Add targeted regression for catalog upload/preview/score behavior as needed. |
| Browser MCP visual parity | Same viewport, theme, account and seeded charts before/after. Capture chart list, detail/preview and missing-chart state (as applicable); no ticket mockup attached. Compare screenshot layouts/content, exercise multiple difficulties, preview audio and download action, inspect real response/network and console. Record tool/action, evidence links and pass/fail; no human acceptance. Native acceptance not required unless implementation introduces platform-specific changes. |
| CI / build | Frozen install, affected common/web/API lint, format, checks and tests; `bun run --filter=dtx-api gen-schema` followed by `bun run --filter=dtx-web lint:codegen`; no public SDL change. `bun run --filter=dtx-api build:preprod` dry-run (no remote deployment) and existing required CI checks green. |
| Pre-prod cutover | Apply additive migration, pause writes, dry-run/apply/verify backfill with counts and exact-key parity, deploy writer+reader together, MCP smoke (published/unpublished/read/upload/preview/download and derivative), resume writes. Verify Workers Builds promotion policy first. Record rollback and repeat procedure for production; production cutover only after pre-prod passes and explicitly authorized. |

- [ ] Record real commands, results, screenshot links, timings/query counts (before/after if available), migration/backfill reports and residual limitations in PR description. Keep artifacts out of repository except lightweight evidence as repo conventions require.
- [ ] Recheck main and HPA-1039 merge conflicts before requesting implementation review. One PR closes HPA-1045; no separate migration/backfill PR, no unrelated UI/Drive cleanup or new infrastructure.

## Review checkpoints

- Do we preserve actual score/Drive atomicity, existing visibility, and error shape rather than just matching mock expectations?
- Does persisted inventory cover every consumer and writer, including generated derivative and direct fixture paths? Do reads remain list-free for complete selection?
- Does backfill preserve HPA-1037/#377's chosen exact chart keys and legacy missing cases? Can operations verify and rerun before promotion?
- Are DB schema history, generated SQL, auth config and GraphQL SDL intact?
- Is this the smallest architecture that makes D1 authoritative? Remove any unneeded adapter/cache/reconciliation mechanism before merge.

All acceptance and deployment steps are pending. This draft contains planning only.
