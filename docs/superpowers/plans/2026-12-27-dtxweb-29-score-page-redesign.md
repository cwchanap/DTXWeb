# DTXWEB-29: Score page redesign, implementation plan

[Plane DTXWEB-29](https://app.plane.so/cwchanap/browse/DTXWEB-29/) · [Design spec](../specs/2026-12-27-dtxweb-29-score-page-redesign-design.md)

One PR. The steps are ordered so that each one can be tested before the next builds on it.

**Inputs on the ticket:** mockups `01-desktop-overview.png`, `02-desktop-songs.png`, `03-desktop-song-detail.png` and `04-desktop-skill-50.png`, and the clickable `score-page-mockup.html`. The 11 icon originals are in `cwchanap/DTXManiaCX`, branch `claude/project-thread-l70py8`, folder `docs/art-raw/score-page/`.

## Implementation

### 1. Native reader

- [ ] Limit the reader to 1.00x drum scores, and add the clear meter, chart id and cover path.
- [ ] Grade the rounded rate as the game does.
- [ ] Turn on the asset protocol with an empty scope, allow the covers found in the database, and update the content security policy.
- [ ] Extend the Rust tests: other-speed rows, meter present, missing and malformed, relative and absolute covers, and the rounding boundary.
- [ ] Regenerate the native TypeScript types.

### 2. Shared score module in `@dtx/common`

- [ ] Add the `./score` export with the data shape and calculations, and unit tests for every rule in the spec table.
- [ ] Add the icons, scaled to about 400 px and saved as WebP, and the EN and JP labels.
- [ ] Build Overview, Songs, Song and Skill 50 from the mockup, including the empty, not played, failed, no cover and no meter states.
- [ ] Add the Orbitron font for headings and large numbers.
- [ ] Add component tests for search, sorting, navigation and difficulty selection.

### 3. Desktop data and cloud

- [ ] Add `scoreSource`: merge copies, match to the cloud catalog, build the shared shape. Unit test each matching rule and the choice between copies.
- [ ] Load the cloud catalog once, and save manual links by title and artist.
- [ ] Move the upload code into `scoreUpload` without changing its batching or messages, and move its tests with it.

### 4. Desktop page

- [ ] Rewrite `Scores.svelte` around the shared pages: choose `songs.db`, re-read, and Upload with the linked count in the header.
- [ ] Add the link dialog to the song page.
- [ ] Open the page without sign-in in `NavRail` and `AppShell`, and update their tests.

### 5. Clean up

- [ ] Delete `ScoreSongCard`, `ScoreChartRow`, paging, per-song link restoring, unused labels, and `fetch_cloud_song_charts`, whose only caller is the old page. Keep `fetch_cloud_song`, which `SongDetails` uses.

### 6. Desktop E2E

- [ ] Under the `e2e` feature, look for the default `songs.db` inside `DTX_E2E_DATA_DIR`.
- [ ] Add a Bun script that builds `songs.db` and covers from a small JSON file. Commit synthetic songs only: two copies, an other-speed score, an excellent, a full combo, a failed chart, an unplayed chart, a song without a meter, one without a cover, and a Japanese title.
- [ ] Add a `score-pages` WebdriverIO spec for the acceptance checks below.

## E2E acceptance criteria (MCP)

An agent runs every check on one platform (Linux). Screenshots go in the PR description and are not committed.

**Automated flows (`score-pages` spec)**

- [ ] Signed out, the Score page opens and all four pages can be reached. No cloud control is shown.
- [ ] Overview shows the expected skill, medal levels and counts, and bar counts for the fixture.
- [ ] Songs shows one row for the two copies. Search finds a song by title and by artist, and every column sorts.
- [ ] The Song page shows the values of the selected difficulty, the clear meter when there is one, and the "Not played" and "Failed" states.
- [ ] Skill 50 is in order, and its total equals the one on Overview.
- [ ] The other-speed score appears nowhere.
- [ ] A cover from disk loads, and a song without one shows the placeholder.
- [ ] Signed in with a stubbed catalog, an exact match is linked, an unclear one is not, a manual link survives a restart, and Upload sends the kept records of linked songs only.
- [ ] With the catalog request failing, all four pages still work.

**Visual parity (Tauri MCP bridge)**

- [ ] Build a temporary `songs.db` from the data inside `score-page-mockup.html` with the same script. It holds private scores, so do not commit it.
- [ ] Capture the four pages at 1440×900 in English and compare them with mockups 01 to 04: layout, colours, icons, type and spacing. Fix visible differences.
- [ ] Capture the same pages in Japanese and compare them with the mockup's Japanese mode. No text is cut off or left in English.
- [ ] At the 640×560 minimum window size, the pages stay usable without horizontal page scrolling.
- [ ] The Overview numbers equal the mockup's: skill 7,613.53, clear 9.90 with 447 songs, full combo 8.20 with 17 songs, no excellent.

**Checks**

- [ ] Unit tests for `@dtx/common` and `dtx-desktop`, `cargo test`, type checks, lint and format pass.
- [ ] A search of the repository finds no reference to the removed components or command.
