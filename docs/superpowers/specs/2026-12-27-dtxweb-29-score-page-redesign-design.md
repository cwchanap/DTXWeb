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
- Linking to songs published by other users. The Score page links the player's own cloud songs only.
- A language switch in the desktop app. It follows the system language, as today.
- New art. The icons are finished.
- Support for older `songs.db` schemas, and migration of saved links in the old format.
- Table virtualization and a chart library. The list is a few hundred rows and the chart is 18 bars.

## Architecture

```text
songs.db ──> Rust reader ──> scoreSource (desktop) ──> ScoreSong[] ──> @dtx/common/score pages
                                  ▲      │                                 │
cloud catalog + manual links ─────┘      └──> upload             onNavigate / header actions
```

| Module                                         | Responsibility                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| `packages/common/src/lib/score/` (new)         | Data shape, calculations, four pages, theme, icons, EN and JP labels |
| `packages/dtx-desktop/src-tauri/src/scores.rs` | Read-only `songs.db` reader                                          |
| Desktop `lib/scoreSource.ts` (new, pure)       | Merge copies, match to the cloud catalog, build the shared shape     |
| Desktop `services/scoreUpload.ts` (new)        | The existing upload code, moved out of the component                 |
| Desktop `components/Scores.svelte` (rewritten) | Load data, hold the current view, header actions, link dialog        |

`@dtx/common` gets a `./score` export. It knows nothing about Tauri, the cloud or routes.

### Shared data shape

- **Song:** id, title, artist, optional cover URL, optional linked flag, charts.
- **Chart:** id, label, level, plays, clears, full combo, max combo, best rate, best rank, high score, optional clear meter.

`linked` is left out when the app does not know or does not care, which hides every cloud hint. This covers the web app and a signed-out desktop. Rank comes from the data and is never worked out again in the shared code. It is a closed type: SS, S, A, B, C, D, E or none.

The app owns the current view and passes it in with a navigation callback. The desktop keeps it in component state, and the web app can map it to addresses. App-only controls enter through a header snippet and a song-banner snippet.

Labels are two small typed sets inside the shared module, chosen by a `locale` prop of `'en' | 'ja'`. This avoids adding an i18n library to `@dtx/common` and keeping the same text in two apps. The desktop already uses `ja`. The web app calls its Japanese locale `jp` and maps it when it passes the prop.

### Theme and fonts

The desktop's Neon colours live in its own `base.css`, and the web app has a different palette and no bundled fonts. The shared pages therefore carry their own look: one stylesheet in the score module defines its colours as CSS variables on the page root, and the module imports the fonts it uses (Orbitron, Chakra Petch, Sora). The pages use none of the desktop's theme classes, so they look the same in both apps.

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

The shared level is on the display scale, such as 8.13, or null when the chart has none. Each app decodes it once, where it builds the shared shape, with the existing `normalizeLevel` and, on the desktop, both raw level fields. The shared code never decodes again, because doing it twice turns 80 into 0.80 instead of 8.00. The desktop keeps the raw fields for chart matching.

A chart without a level is left out of skill and the bar chart. A chart that was only failed shows the "not played" ring in the table and "Failed" on the song page, as in the mockup.

### Native reader

The column names and rules below were checked against a `songs.db` (schema version 2) created by DTXManiaCX's own code.

| Need                  | Source                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------- |
| Drums at normal speed | `SongScores.Instrument = 0` and `PlaySpeedPercent = 100`                                |
| Charts with drums     | `SongCharts.HasDrumChart = 1`                                                           |
| Clear meter           | `SongScores.ProgressBar`, 64 characters of 0 to 3. Empty or malformed counts as missing |
| Cover                 | `SongCharts.PreviewImage`, relative to the folder of `SongCharts.FilePath`, or absolute |

- Other speeds are separate rows. Today they are mixed into the same chart, so the filter also corrects what gets uploaded.
- The inner join stays. DTXManiaCX creates a normal-speed drum row for every chart that has drums, including charts never played or played only at another speed, so unplayed charts are returned. An outer join would add guitar-only charts, which must stay blank. The drum flag is still needed: when a chart is changed to guitar-only, the game updates the flag but keeps the old drum score.
- The fallback query for databases without per-play history is deleted, along with its checks.
- The chart id is added, and the rate is graded after rounding it to two decimals, as DTXManiaCX does. Today 94.996% is S here and SS in the game. Only the grade uses the rounded rate. Skill, excellent and upload keep the raw one, so 99.996% is not an excellent.
- The API grades uploads itself, from the raw rate, and ignores the rank it is sent. Until DTXWEB-30 applies the same rounding there, the cloud stores S for 94.996%. That ticket now carries the requirement.
- The score types are generated from Rust like the other native types, and the hand-written copies in `scoreTypes.ts` are deleted.

### Covers

Covers use Tauri's [asset protocol](https://v2.tauri.app/security/asset-protocol/), so the webview loads them from disk only when they scroll into view. This needs the `protocol-asset` feature and the asset source in the image policy of both `tauri.conf.json` and `tauri.dev.conf.json`. The configured scope is empty. The command that reads the database then allows only the exact cover files that it found, and the parser itself stays free of Tauri.

Rejected: returning covers as base64 through a command. It needs its own loading queue and cache for hundreds of images.

### Copies of a song

Songs with the same title and artist become one entry. Titles and artists are compared after normalizing width, case and spaces, with the same helper that cloud matching uses.

- Charts are merged across copies only, by difficulty label. A chart without a label is matched by its level instead. When a copy has a label more than once, the charts with the closest levels are paired first. Two charts inside one copy always stay separate.
- One whole record is kept: cleared before failed, failed before unplayed, then the higher rate. Plays are not added up.
- The first copy that has a cover supplies it.
- Songs that were never played are not listed.

When a song has two charts in the same table column, the cell shows the better record and the song page shows both. Upload uses the same kept records, so the cloud gets what the page shows.

### Matching to the cloud

The app already loads the player's own cloud songs, with their charts, into `simFileStore` after sign-in. The Score page reads that store, so it adds no request of its own. This replaces today's requests per song. Matches are worked out again whenever the store changes: after sign-in, sign-out and the existing cloud refresh. Clear Cache does not reload the store, so matches stay as they are until the next refresh.

1. A saved choice always wins. It is either a chosen cloud song, which that song then claims, or "Leave unlinked". When a chosen song is no longer in the loaded cloud songs, the automatic rules below apply.
2. Title and artist match, and only one song on each side fits.
3. The title alone matches, and only one song on each side fits.
4. Anything else stays unlinked and can be linked from the song page.

Automatic matches are worked out on each load and never saved, so a renamed or deleted song corrects itself. Only the player's choices are saved.

"Leave unlinked" exists because a wrong automatic match has no better song to pick, and uploading to it would replace the scores already there. A song left unlinked stays out of Upload. "Use automatic matching" removes a saved choice.

Choices stay in the existing saved map, keyed by account, title and artist, and saving one account's choices keeps the others'. The old key used the database path and row id, which break when the library is rebuilt.

The upload report names each played chart of a linked song that found no cloud chart. Songs that are not linked and charts set to "none" are left out of it.

The link dialog searches the loaded songs in memory, offers those two actions, and keeps the current per-chart choice. It does not use `CloudSongAutocomplete`, whose search also returns other users' published songs and returns no charts. That component stays for `SongDetails`.

### Signed out and offline

The Score page no longer needs an account. Until the cloud songs are loaded, the linked count, unlinked icons, link button and Upload are hidden, and everything else works. A failed load does not block the pages.

## Trade-offs

- **Shared pages before the web needs them.** This is the ticket's choice. The shape stays limited to what the four pages show.
- **Title-only matches can be wrong** for two different songs with the same title. Requiring a single candidate on both sides keeps this rare. The player can pick another song or leave it unlinked.
- **Own songs only.** Today a score can be linked to a song that another user published. Dropping that removes a second lookup path. It can return when there are other uploaders.
- **Old manual links are dropped.** Automatic matching restores nearly all of them.

## Relation to open work

PR #433 also touches `desktopHost.ts`, `lib.rs`, `Cargo.toml` and the desktop E2E setup. The overlap is small, and whichever merges second rebases.
