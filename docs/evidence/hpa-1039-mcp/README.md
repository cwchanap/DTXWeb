# HPA-1039 focused MCP/UI acceptance evidence

Date: 2026-12-03 (local, UTC-8). Environment: disposable local Cloudflare Miniflare stack
(D1 + R2) seeded by `packages/e2e-web/setup/prepare-stack.ts`; never a developer, pre-production
or production database.

## Stack

```bash
E2E_USER_EMAIL=e2e@example.com E2E_USER_PASSWORD=local-e2e-password-123 \
  bun run packages/e2e-web/setup/prepare-stack.ts

# dtx-api on :8787 with the same Better Auth vars as playwright.config.ts
cd packages/dtx-api && bunx wrangler dev --port 8787 --persist-to .wrangler/state ...
# dtx-web on :5173 pointed at :8787
PUBLIC_DTX_API_URL=http://localhost:8787 PUBLIC_SIMFILE_BUCKET_URL=http://localhost:8787/local-r2 \
  bun run --filter=dtx-web dev
```

## MCP session

Chrome DevTools MCP (`chrome-devtools`), 1440x1000:

1. Signed in at `/login` as the seeded E2E user and reached `/app`.
2. Opened `/app/chart`; the authenticated `ListSimfiles` request
   (`scope: "MINE"`, `page: 1`, `pageSize: 12`) was captured from the MCP network panel and
   its response saved as `chart-list-graphql-response.json` — four seeded D1 rows (1001–1004)
   with the seeded user id and DTX levels. Screenshot: [chart-list.png](https://github.com/cwchanap/DTXWeb/blob/4f2caa228ecd0d72d623cfebeb6e29deb19f72df/docs/evidence/hpa-1039-mcp/chart-list.png).
3. Opened the first card's Actions menu → Delete; the confirmation modal rendered with the
   shared Lucide `TriangleAlert` icon. Screenshot: [delete-modal.png](https://github.com/cwchanap/DTXWeb/blob/4f2caa228ecd0d72d623cfebeb6e29deb19f72df/docs/evidence/hpa-1039-mcp/delete-modal.png). The modal was then
   focused and dismissed with Escape; the chart list and chart 1001 remained.
4. Opened `/editor/1004` (the SET.def seeded chart) and `/preview/1002`.

During the session the remote MCP connection dropped when the environment restarted. The
editor/preview screenshots were recaptured on the same still-running seeded stack with
Playwright (the tool used by the existing E2E suite). The chart-list screenshot, delete-modal
screenshot and D1-backed GraphQL response above were captured directly through the MCP session.

The preview page builds `fileUrl` from the API's `PUBLIC_SIMFILE_BUCKET_URL`
(`https://chart.hapadona.com`) because Miniflare R2 is not served over HTTP. As the existing
`packages/e2e-web/preview.spec.ts` does, the DTX transport was fulfilled from the checked-in
`fixtures/preview-tempo.dtx` fixture; the page, GraphQL data and VexFlow rendering are real.

## Visual check

- Sidebar: `EighthNotes`/`CircleCheck`/`SquarePen` icons align with My Charts, Scores and Editor;
  Profile/Logout icons align in the header; no "Play Game" link in the expanded sidebar or in
  the collapsed state asserted by `auth-lifecycle.spec.ts`.
- Chart list: `User`, `EighthNotes` and `Image` fallback icons align with artist/BPM/preview text;
  cards are not clipped at 1440 px.
- Delete modal: `TriangleAlert` sits inside the red badge; title, copy and buttons render (body
  copy contrast is low in this capture).
- Editor: chart 1004 is loaded (title "Test Sample Song", Artist "Test Artist", BPM 120,
  Level 85). Tabs, grid-spacing buttons and the Phaser grid render with Tailwind styling intact.
- Preview: seeded chart 1002 renders real VexFlow notation, transport and Export MusicXML with
  no layout/clipping regressions.

## Files

- `chart-list-graphql-response.json` — authenticated `ListSimfiles` response (MCP network capture).
- [chart-list.png](https://github.com/cwchanap/DTXWeb/blob/4f2caa228ecd0d72d623cfebeb6e29deb19f72df/docs/evidence/hpa-1039-mcp/chart-list.png) — authenticated chart list with expanded sidebar (MCP).
- [delete-modal.png](https://github.com/cwchanap/DTXWeb/blob/4f2caa228ecd0d72d623cfebeb6e29deb19f72df/docs/evidence/hpa-1039-mcp/delete-modal.png) — delete confirmation modal (MCP).
- [editor.png](https://github.com/cwchanap/DTXWeb/blob/4f2caa228ecd0d72d623cfebeb6e29deb19f72df/docs/evidence/hpa-1039-mcp/editor.png) — editor with seeded chart 1004 loaded.
- [preview.png](https://github.com/cwchanap/DTXWeb/blob/4f2caa228ecd0d72d623cfebeb6e29deb19f72df/docs/evidence/hpa-1039-mcp/preview.png) — preview of seeded chart 1002 with real notation.
