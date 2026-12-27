# DTXWEB-29: Redesign the desktop Score page in CX Neon style

[Plane DTXWEB-29](https://app.plane.so/cwchanap/browse/DTXWEB-29/) (was HPA-876) · [Implementation plan](../plans/2026-12-27-dtxweb-29-score-page-redesign.md) · Unblocks [DTXWEB-30](https://app.plane.so/cwchanap/browse/DTXWEB-30/) (web page and API). Baseline `90793189`.

## Problem

The desktop Score page is an upload tool. It lists raw charts, asks the player to link every song by hand, and shows nothing about how they are doing. The web app will need the same score pages next, so building them inside the desktop app would mean building them twice.

## Goal and scope

Replace the page with four score pages that match the ticket mockups: **Overview**, **Songs**, **Song** and **Skill 50**. The pages, their calculations and their icons live once in `@dtx/common`. The desktop app supplies the data, the navigation and the cloud controls.

In scope:

- The four shared pages in English and Japanese, with the 11 painted rank and medal icons.
- Reading the clear meter, the cover path and normal-speed scores from `songs.db`.
- Local covers, with a placeholder when a song has none.
- Automatic matching of local songs to cloud songs. Manual linking stays for the rest.
- Opening the Score page while signed out or offline.
- Removing the old sync-only layout.

### Non-goals

- The web page, the API and uploading the clear meter (DTXWEB-30).
- Judgement counts, recent plays, history over time, guitar and bass.
- Changes to chart-to-chart matching, upload batching or the upload API.
- New art. The icons are finished.
- Support for older `songs.db` schemas, and migration of saved links in the old format.
- Table virtualization and a chart library. The list is a few hundred rows and the chart is 18 bars.

## Architecture

```text
songs.db ──> Rust reader ──> scoreSource (desktop) ──> ScoreSong[] ──> @dtx/common/score pages
                                  ▲      │                                 │
cloud catalog + manual links ─────┘      └──> upload             onNavigate / header actions
```

| Module                                         | Responsibility                                                   |
| ---------------------------------------------- | ---------------------------------------------------------------- |
| `packages/common/src/lib/score/` (new)         | Data shape, calculations, four pages, icons, EN and JP labels    |
| `packages/dtx-desktop/src-tauri/src/scores.rs` | Read-only `songs.db` reader                                      |
| Desktop `lib/scoreSource.ts` (new, pure)       | Merge copies, match to the cloud catalog, build the shared shape |
| Desktop `services/scoreUpload.ts` (new)        | The existing upload code, moved out of the component             |
| Desktop `components/Scores.svelte` (rewritten) | Load data, hold the current view, header actions, link dialog    |

`@dtx/common` gets a `./score` export. It knows nothing about Tauri, the cloud or routes.

### Shared data shape

- **Song:** id, title, artist, optional cover URL, optional linked flag, charts.
- **Chart:** id, label, level, plays, clears, full combo, max combo, best rate, best rank, high score, optional clear meter.

`linked` is left out when the app does not know or does not care, which hides every cloud hint. This covers the web app and a signed-out desktop. Rank comes from the data and is never worked out again in the shared code.

The app owns the current view and passes it in with a navigation callback. The desktop keeps it in component state, and the web app can map it to addresses. App-only controls enter through a header snippet and a song-banner snippet.

Labels are two small typed sets (`en`, `ja`) inside the shared module, chosen by a `locale` prop. This avoids adding an i18n library to `@dtx/common` and keeping the same text in two apps.

### Calculations

One pure module, following the ticket:

| Value        | Rule                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------- |
| Chart skill  | Best rate × current level × 0.2, cleared charts only                                         |
| Song skill   | The song's highest chart skill                                                               |
| Total skill  | Sum of the 50 highest song skills                                                            |
| Medals       | Highest level and number of songs for clear, full combo and excellent (rate of 100%)         |
| Bar chart    | 18 ranges of 0.50 from 1.00 to 9.50. A song counts once per range. The last covers 9.50–9.99 |
| Table column | BASIC, ADVANCED, EXTREME, MASTER by label, and every other label in FULL / REAL              |

Levels go through the existing `normalizeLevel`. A chart without a level is left out of skill and the bar chart. A chart that was only failed shows the "not played" ring in the table and "Failed" on the song page, as in the mockup.

### Native reader

- Return normal-speed (1.00x) drum scores only. Today other speeds are mixed into the same chart, so this also corrects what gets uploaded.
- Add the clear meter, the chart id and the absolute cover path. A malformed meter counts as missing.
- Grade the rate after rounding it to two decimals, as DTXManiaCX does. Today 94.996% is S here and SS in the game.

### Covers

Covers use Tauri's [asset protocol](https://v2.tauri.app/security/asset-protocol/), so the webview loads them from disk only when they scroll into view. The configured scope is empty. While reading the database, Rust allows only the exact image files that it found. The content security policy gains the asset source for images.

Rejected: returning covers as base64 through a command. It needs its own loading queue and cache for hundreds of images.

### Copies of a song

Songs with the same title and artist become one entry. For each difficulty label, the entry keeps one whole record: a cleared one before a failed one, then the higher rate. Plays are not added up across copies. Upload uses the same kept records, so the cloud gets what the page shows. Songs that were never played are not listed.

### Matching to the cloud

One load of the user's own cloud songs (title, artist and charts, from the existing `fetch_user_simfiles`) replaces today's requests per song. Titles and artists are compared after normalizing width, case and spaces.

1. A saved manual link always wins and claims its cloud song.
2. Title and artist match, and only one song on each side fits.
3. The title alone matches, and only one song on each side fits.
4. Anything else stays unlinked and can be linked from the song page.

Automatic matches are worked out on each load and never saved, so a renamed or deleted song corrects itself. Only manual links are saved, keyed by title and artist. The old key used the database path and row id, which break when the library is rebuilt.

The link dialog reuses `CloudSongAutocomplete` and keeps the current per-chart choice.

### Signed out and offline

The Score page no longer needs an account. Without a loaded cloud catalog, the linked count, unlinked icons, link button and Upload are hidden, and everything else works. A failed catalog load does not block the pages.

## Trade-offs

- **Shared pages before the web needs them.** This is the ticket's choice. The shape stays limited to what the four pages show.
- **Title-only matches can be wrong** for two different songs with the same title. Requiring a single candidate on both sides keeps this rare, and a manual link fixes it.
- **Old manual links are dropped.** Automatic matching restores nearly all of them.

## Relation to open work

PR #433 also touches `desktopHost.ts`, `lib.rs`, `Cargo.toml` and the desktop E2E setup. The overlap is small, and whichever merges second rebases.
