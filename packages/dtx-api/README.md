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
