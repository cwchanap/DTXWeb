# dtx-api

Cloudflare Worker that hosts the project's GraphQL API at `api.dtx.hapadona.com`.

- `POST /graphql` — Yoga + Pothos schema
- `GET /graphql` — GraphiQL playground (pre-prod only, `GRAPHIQL=true`)
- `GET /healthz` — liveness probe

See `../../docs/superpowers/specs/2026-05-16-api-server-migration-design.md` for the parent design.

## Catalog files and inventory

Chart, preview and SET.DEF files for a catalog simfile are published through the
authenticated `POST /upload` endpoint (the desktop app's create/upload flow).
After each successful R2 put the Worker records the exact key, size and
`uploaded` timestamp in `simfile_objects`, and derives `simfiles.r2_preview_key`
from that inventory. Readers resolve a chart from `dtx_files.r2_key` matched to
the same simfile's inventory row; nothing is matched or guessed at read time.

`scripts/cli.py upload_r2` is for unrelated static assets (for example release
artifacts). It does not create catalog records or inventory rows, so do not use
it to publish simfile files.

Exceptional operator repair is explicit and by known key: upload the object
through `/upload` (or `wrangler r2 object put` for a local fixture), then set
`dtx_files.r2_key = '<simfileId>/<exact-name>.dtx'` for the chart ID and write
the matching `simfile_objects` row with the real R2 size/uploaded metadata. If
the chart row itself is gone, recreate the record instead. There is no public
repair mutation, admin endpoint or runtime fallback that guesses the key.

## One-time legacy inventory backfill

Existing catalog rows created before the exact-key contract have no
`dtx_files.r2_key` and no inventory. The operator-only
`backfill:inventory` script lists each song prefix, records every actual R2
object (`key`, `size`, `uploaded`) and assigns exact chart keys through the
legacy matcher. The matcher lives in `src/scripts/` and is never imported by
the Worker; it exists only until the production cutover succeeds.

The package script runs the Node entry point
(`src/scripts/backfill-simfile-inventory.node.mjs`). It requires Node 22.18+ or
Node 23.6+ (TypeScript type stripping is enabled by default there; verified on
Node 26.13). The package script cannot forward `--experimental-strip-types`, so
the wrapper exits with a version error on older runtimes. The resolve hook
handles the repo's extensionless TypeScript imports.

```
# dry run (default; no writes)
bun run --filter=dtx-api backfill:inventory --env=local
# apply for specific songs, then verify
bun run --filter=dtx-api backfill:inventory --env=local --apply --ids=42,43
bun run --filter=dtx-api backfill:inventory --env=local --check --ids=42,43
# after a full catalog backfill, verify without --ids
bun run --filter=dtx-api backfill:inventory --env=local --check
```

- `--env=local|pre-prod|production` selects an explicit operator binding config
  in `operator/` (local has no `remote`; pre-prod/production set
  `remote: true` and are used with Wrangler `remoteBindings`). Normal Worker
  config must never gain `remote: true`.
- Local runs use `DTX_BACKFILL_PERSIST_TO` (the `v3` directory inside a
  `wrangler --persist-to` root; default
  `packages/dtx-api/.wrangler/state/v3`) so they read the same persisted state
  as `wrangler dev` / the Playwright stack.
- Run only against a frozen catalog: pause uploads, direct R2 writers and BGM
  jobs. Each song is one bounded D1 batch (inventory replace + chart keys +
  preview); reruns are idempotent and resume interrupted runs per song.
- Stored nonnull keys are never reinterpreted. A song with unresolved rows is
  matched over its complete ordered row list; conflicting or duplicate
  assignments fail that song and the run exits nonzero.
- The report shows a small sample of chart ID -> exact key pairs and labels
  dry-run proposals as `proposed ... (dry run, not written)`, so a proposal is
  never mistaken for a committed assignment. Only apply-mode assigned-chart
  counts and samples are limited to songs whose per-song write succeeded; a
  failed or conflict-skipped song contributes none. Dry-run/check counts
  describe unwritten proposals or pending assignments, and `inventory objects`
  is an enumeration count that can include songs later skipped.
- `--check` verifies inventory metadata and pending chart keys against the
  live listing, and exits nonzero on any mismatch, conflict or incomplete read.
- Production `--apply` additionally requires
  `DTX_ALLOW_PRODUCTION_BACKFILL=1` and the explicit authorization in the
  HPA-1045 rollout plan. CI never runs this script against a live environment.
- The final matcher-deletion commit also removes
  `packages/e2e-web/fixtures/mixed-set.def`, which only the temporary legacy
  matcher test reads; independent SET.DEF parser coverage stays.

## Read-only full-corpus parity

`parity:inventory` executes the same GraphQL reads against the actual old
schema and this branch's schema over the real D1/R2 corpus and requires a zero
semantic JSON diff. It enumerates every D1 simfile ID/owner and chart row,
compares paginated PUBLISHED/MINE/myScoredSimfiles lists and per-simfile details
(including nullable chart `fileUrl` and the separate `fileSizeBytes`/
`fileEncoding` selection), and uses a fresh synthetic owner context per request
(no sessions). It never writes: the R2
wrapper rejects `put`/`delete`, and the branch read path must issue zero R2
calls.

```
# old root = worktree/archive of the actual pre-change revision
git worktree add /tmp/hpa1045-base <baseline-sha>
(cd /tmp/hpa1045-base && bun install --frozen-lockfile)
bun run --filter=dtx-api parity:inventory --env=local \
  --base-root=/tmp/hpa1045-base --out=/tmp/hpa1045-parity.json
```

- `--env` selects the same operator configs as the backfill; local reads
  `DTX_BACKFILL_PERSIST_TO`, remote modes need `CLOUDFLARE_API_TOKEN`.
- The baseline checkout needs its own installed dependencies (the `bun install`
  above); the runner routes that checkout's `graphql` imports to this
  checkout's copy, so both schemas share one GraphQL module instance instead of
  failing across duplicated installs.
- Every PUBLISHED, MINE and myScoredSimfiles list must return without errors,
  and its count/IDs/charts are reconciled against the enumerated D1 simfiles
  and chart rows. Every scoring user gets a myScoredSimfiles scenario, including
  one whose only scores are on another owner's unpublished simfile; only
  visible scored simfiles contribute expected IDs, so that user's empty list is
  asserted instead of being skipped. The separate chart-metadata read keeps its
  expected `DTX chart file not found in R2` errors. An error or omitted row on
  both schemas therefore fails instead of producing a false PASS.
- `--out=<path>` writes sanitized evidence (counts, hashed owner IDs,
  per-scenario pass/fail and first-diff paths only); without it the JSON goes
  to stdout.
- Exit code 1 on any semantic diff, unreconciled list, branch R2 call, or SDL
  change beyond the intentional `DtxFileInput.fileName` input field.
- Run only against a frozen catalog. The comparison is the gate before
  deploying the new reader/writer; it is not a reconciliation tool.
