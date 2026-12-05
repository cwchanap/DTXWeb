# HPA-1045 — Implementation plan (revision 2)

**Design:** [Drizzle-only API and persisted R2 catalog](../specs/2026-12-05-hpa-1045-api-drizzle-r2-inventory-design.md)  
**Linear:** [HPA-1045](https://linear.app/cwchanap/issue/HPA-1045/dtxwebrefactor-api-drizzle-only-data-layer-and-stored-r2-keys)  
**Delivery:** One draft PR including implementation, tests, migration tooling and evidence. The design defines behavior. All tasks below are pending.

## 0. Baseline and feasibility

- [ ] Rebase latest main; account for #388/#389 incidental manifest/CI/fixture changes without absorbing HPA-1039. Run baseline API tests/check, schema generation and targeted web E2E in disposable checkout. Capture one baseline web chart list/preview via browser MCP with fixed chart IDs, theme, viewport.
- [ ] Enumerate db/types.ts importers, production prepare/batch statements, R2 writers, every chart create caller and actual read GraphQL operations. Confirm desktop filename flow and current concurrent upload path. No serial-upload assumption.
- [ ] Probe real Miniflare Drizzle insert-select + conflict update + returning + typed batch for visibility-gated score replacement, rollback and Drive conditional writes. Use typed sql projections where needed; no full raw statement fallback. Prove app baseline snapshot/generation, numbered migration publishing and existing migration parser.
- [ ] Probe installed Wrangler getPlatformProxy in supported Node.js runtime, explicit operator-only config (remote:true for both bindings in remote modes, disabled for local), dispose, D1 batch and R2 pagination/range GET. Verify local persistence path and pre-prod binding pair with read-only checks; no production probe writes. Use existing Wrangler, not S3 adapter or generated SQL. Revise plan in this PR if a feasibility assumption fails.

## 1. Drizzle-only data layer (before catalog changes)

**Files:** `packages/dtx-api/src/db/{schema,queries,types}.ts`, `db/queries.integration.test.ts`, `db/queries.test.ts`, `db/types.test.ts`, schema/context/service/REST consumers.

- [ ] Align existing Drizzle schema with migrated D1 schema; extend createDrizzleDb to score tables. Infer select/insert shapes, camelCase internal fields, narrow domain/update inputs; preserve public/published projection visibility. Convert joined shapes, delete duplicate row interfaces and types.ts/types.test.ts.
- [ ] Convert reads: owner/visibility, detail/list/search, chart and score joins, paging/counts, escaped LIKE, next display ID, profile and batched score reads; preserve order and D1 binding limits.
- [ ] Convert writes: create/update, owner-constrained/guarded Drive update, createDtxFiles, profile upsert, delete; keep atomic predicates and generic Drive URL guard. Drop partial-schema sqlite_master probe, retain ordered dependent delete batch and missing-row behavior.
- [ ] Convert score replacement last, after probe; preserve execution-time visibility predicates across aggregate upsert/delete/child inserts, single atomic D1 batch, stable aggregate ID/createdAt, score ordering and rollback. No precheck-only replacement.
- [ ] Inventory unique behavior in mock-based queries.test.ts and move uncovered cases only to real-D1 integration tests before deleting it. Keep useful existing integration regressions (HPA-193 and Drive guards) and service logic mocks; do not mechanically port builder/bind tests.
- [ ] Run API test/check and gen-schema before catalog changes; no SDL diff at this checkpoint.

## 2. Generated migration and inventory

**Files:** db/schema.ts, db/queries.ts, d1-migrations/, app-only drizzle config/snapshot directory, API scripts, CI lint/check, migration tests.

- [ ] Reconcile app schema with actual D1 DDL. Generate initial app snapshot/journal outside d1-migrations, do not apply its CREATE TABLE SQL. Keep auth config and historical numbered migrations immutable.
- [ ] Add simfile_objects(key PK, simfile_id FK cascade, size, uploaded, simfile_id index), dtx_files.r2_key nullable, simfiles.r2_preview_key nullable. No revision or ETag. Generate additive migration (0009 if still next), publish generated SQL to numbered file, commit metadata, add CI no-op generation/published SQL consistency check.
- [ ] Verify fresh migration stack; update hardcoded filename assertion in queries.integration.test.ts (181–191) and reset/drop list for new table. Playwright auto-discovers SQL; no duplicate discovery check. Review SQL for strictly additive DDL (no table rebuild/DROP); verify existing rows in pre-prod upgrade rehearsal rather than new heavyweight suite; focused upgrade smoke if not strictly additive.
- [ ] Implement typed inventory upsert (uploaded timestamp guard), list by simfile IDs ordered by binary key, preview selection from inventory and per-song replace for backfill. Chart key is declared independent of inventory existence; LEFT JOIN by simfile ID and exact key. Test metadata, constraints, empty/missing, duplicate basenames across songs and overwrite behavior.

## 3. Exact filename creation contract and simple writers

**Files:** dtx-api schema/simfile.ts, services/createSimfile.ts, db/queries.ts; dtx-desktop src-tauri/src/{songs,api_contracts,simfile}.rs, renderer SongDetails.svelte, generated native contracts, related tests; API upload/BGM workflows and scripts.

- [ ] Add required DtxFileInput.fileName String!; pass actual Rust parse_dtx_folder file_name through camelCase DtxLevel serialization, SongDetails parsed state + create mapper, CreateSimfileLevelInput and simfile.rs GraphQL payload. Update all actual create callers and fixtures. Validate nonblank top-level DTX basename and reject colliding sanitized keys before create; use same sanitizeFilename as upload. Store expected r2_key by D1 chart ID when createSimfileWithDtx inserts charts. Preserve in create/detail/list projections. No optional fallback for old clients.
- [ ] Test parser, Rust serialization, renderer create payload, API input validation/creation and real create-before-upload. Cover distinct same-label/level charts, Unicode/case filenames, sanitized duplicate rejection and old payload missing required field. Run native type generation and API gen-schema + web codegen; only new required input field in public SDL.
- [ ] In uploads.ts record actual successful R2 put key/size/uploaded synchronously before returning 200. Use Drizzle upsert with excluded.uploaded >= stored.uploaded; independent concurrent uploads require no matcher, revision, retry loop or HEAD. For preview.mp3, select from committed inventory in same D1 batch, top-level first then BINARY key; test opposite completion order, legacy nested preview, explicit URL override. Test failed put, D1 failure + same-key retry, stale overwrite timestamp, SET.DEF upload and unmatched chart becoming present only when exact key uploaded. Document equal timestamp tie limitation.
- [ ] Add inventory update for BGM derivative put result and reuse derivative HEAD in cached path. Preserve source guard/cache purge/workflow behavior. Verify delete inventory cleanup alongside R2 cleanup and D1 child batch. Audit other R2 put/delete paths.
- [ ] Direct CLI catalog publishing uses authenticated API instead; keep upload_r2 for unrelated assets. Document explicit inventory refresh and manual chart-ID/exact-key repair for legacy missing/renamed records, no new public endpoint, no runtime guessing. Update local seed/fixtures to set declared chart keys and inventory metadata.

## 4. Legacy-only backfill and D1 GraphQL reader

**Files:** existing services/r2Enrichment.ts and tests (temporary extraction then removal), lib/r2Files.ts, src/scripts/backfill catalog CLI/config, schema/simfile.ts, schema/builder.ts, context.ts, API GraphQL tests, manifest/lockfile.

- [ ] Split discoverCatalogFiles into list + matcher over prelisted objects, using narrow known-key reader; reuse existing matching tests through minimal wrapper. Return exact keys and preserve complete legacy ordered row mapping. Remove dead downloadUrl calculation, isolate-wide probe cache and batch wrappers. No frozen duplicate oracle. Move legacy matcher to script-only boundary, never import it from Worker.
- [ ] Reuse backfill-bgm-m4a.ts CLI pattern and Node.js getPlatformProxy (separate explicit local/pre-prod/prod binding config). Use typed Drizzle and existing R2 list/get, default dry-run, apply/check, optional IDs, complete pagination, correct env pairing, nonzero incomplete/ambiguous failure and dispose. In frozen initial migration, replace per-song inventory/assignments in bounded D1 batch. For songs with unresolved legacy rows match complete legacy row order, preserve previous nonnull keys and fail on disagreement. Known missing charts retain null only if baseline agrees. Test idempotency, no-write dry-run, retry after interruption, missing/empty and legacy duplicate/nested/case paths; no mutation against live production from CI.
- [ ] Add Pothos dataloader compatible with current core. One inventory loader by simfile ID for files/hasUploadedFiles, one authenticated score loader using listUserChartScores and exact key ordering. Chart URL/size LEFT JOIN actual inventory on exact key and simfile ID; missing fileUrl null and size/encoding INTERNAL preserved. Preview from explicit DB override or stored key; downloadUrl remains external DB-only. files order BINARY key. Preserve owner projections and auth cache.
- [ ] Delete four manual caches, AST selection walkers and read-time matching/list/header probes. Clear/prime loader entries after mutations or use fresh authoritative row. Verify aliased/fragments, full-selection and per-user request isolation, non-linear D1 batch counts, unchanged read SDL. Keep operational ZIP/delete/transcode lists.
- [ ] Instrument actual R2 binding (extend simfileTestHarness for focused tests; use real local stack for E2E) and assert zero LIST calls in full single/list GraphQL reads, including all inventory fields. Tests cover multiple difficulties, missing file null/error, preview-only, explicit override, object ordering and derivative.
- [ ] Complete pre-prod cutover/parity below with tested legacy script; pin exact runnable commit and commands for production/rollback. Remove legacy r2Enrichment matcher, wrappers and discovery tests from final tree in this same PR. No long-lived matcher, no follow-up. Preserve actual regression evidence from the pre-removal commit. Local E2E fixture SQL does not depend on removed matcher.

## 5. Verification and cutover gates

Run local E2E only in a disposable checkout: prepare-stack resets local state. Do not count planned tests as completed.

| Gate | Evidence / expected result |
| --- | --- |
| API + migration | API test/check; fresh migrated D1 and real CRUD/score/Drive regression and generated migration checks. Pre-prod additive upgrade preserves existing rows. |
| Backend MCP E2E | Real local API/D1/R2: create with filenames, upload chart/preview/SET.DEF/sample, overwrite, full single/list read, score import/read, owner/other-user denial, delete/no orphan, external Drive URL, exact file fetch and ZIP download. Verify actual inventory and zero read-time R2 LIST with instrumented binding (not mocked GraphQL); derivative writer integration + real workflow pre-prod. |
| Web MCP | One focused same-viewport/theme/data before/after chart list and preview screenshot check (no ticket mockup); exercise multiple difficulties, chart load/audio preview/playback and download, inspect network/console. Run web Playwright E2E. Screenshot is supplemental to JSON parity, but retained for required project acceptance. |
| Desktop MCP | Actual desktop on one supported OS: parse folder with two differently named charts (same label/level if possible), create record through real Rust IPC and GraphQL against local API, upload concurrently, confirm stored keys and chart URLs map correctly. Native Rust/contract is intentionally changed; one OS is sufficient, no duplicated native platform acceptance. Run affected Rust and renderer tests. |
| CI/build | Frozen install, affected API/web/common/desktop lint/format/check/test, Rust fmt/clippy/tests, native generated types, gen-schema then web codegen verification, only fileName input SDL change; API pre-prod Worker dry-run build and required CI checks. |
| Pre-prod real-data parity | Before new deployment freeze all catalog writes/metadata edits/BGM jobs, apply additive migration; capture owner-authorized paginated published/MINE list and detail responses for every D1 simfile ID, including unpublished via respective owners. Collect nullable fileUrl and full fileSizeBytes/fileEncoding selection separately, preserve errors and ordering. Dry-run/apply/check legacy backfill. Activate new writer/reader together, repeat identical requests and require zero semantic JSON diff, verify explicit preview/Drive behavior and smoke before resuming writes. |
| Production rollout | Verify Workers Builds auto-promotion control; no new reader before migration + pinned backfill + verification. Production after pre-prod success and explicit authorization, follow same frozen cutover and parity check. Rollback old deployment against additive schema; re-run appropriate inventory/backfill repair if old writers changed data before reactivation. |

- [ ] Record exact commands, response parity coverage/counts and diff, screenshot links, MCP actions/results, migration/backfill/zero-list evidence, pinned script commit and residual limitations in PR. No large committed artifacts, no human acceptance.
- [ ] Recheck latest main and merge conflicts; keep same PR for HPA-1045. No feature work for HPA-1043/HPA-1039, no new runtime discovery/reconciliation, no legacy create payload support.

## Review checkpoints

1. Does exact fileName survive every desktop contract boundary, eliminating all live chart identity guessing?
2. Do inventory/preview writes preserve deterministic ordering under concurrency without revision machinery?
3. Are real-D1 atomicity, authorization, Drive guard and score constraints intact?
4. Does pinned legacy backfill preserve real GraphQL responses for all pre-prod songs and is the matcher removed from final tree?
5. Is only the intentional required creation input different, and are backend/web/desktop automated acceptance gates met?

All implementation, feasibility, tests and rollout remain pending. This revision changes planning only.
