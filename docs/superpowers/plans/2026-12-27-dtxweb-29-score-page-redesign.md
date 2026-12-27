# DTXWEB-29: Score page redesign, implementation plan

[Plane DTXWEB-29](https://app.plane.so/cwchanap/browse/DTXWEB-29/) · [Design spec](../specs/2026-12-27-dtxweb-29-score-page-redesign-design.md)

One PR, with one commit per step. Each step ends with its own check, which must pass before the next step starts.

**Inputs on the ticket:** mockups `01-desktop-overview.png`, `02-desktop-songs.png`, `03-desktop-song-detail.png` and `04-desktop-skill-50.png`, and the clickable `score-page-mockup.html`. The 11 icon originals are in `cwchanap/DTXManiaCX`, branch `claude/project-thread-l70py8`, folder `docs/art-raw/score-page/`.

## Implementation

### 1. Native reader and test database

- [ ] Limit the reader to normal-speed drum scores of charts that have drums, add the clear meter, chart id and cover path, and grade the rounded rate as the game does.
- [ ] Delete the fallback query for databases without per-play history, with its checks and tests.
- [ ] Turn on the asset protocol: Cargo feature, empty scope, and the image policy in both the normal and the dev config. Allow the covers found by the read command.
- [ ] Generate the score types from Rust and delete the hand-written copies.
- [ ] Add a Bun script that builds `songs.db` and covers from a small JSON file, using the schema of a database that DTXManiaCX created. Commit synthetic songs only: two copies, a chart played only at another speed, an excellent, a full combo, a failed chart, an unplayed chart, a guitar-only chart, a guitar-only chart with an old drum score, a song without a meter, one without a cover, and a Japanese title.
- [ ] Under the `e2e` feature, make `dtxmania_platform_base_dir` use `DTX_E2E_DATA_DIR`.
- [ ] Extend the Rust tests: speed filter, unplayed charts, guitar-only charts with and without an old drum score, meter, relative and absolute covers, and grading (94.996 is SS, 99.996 is not an excellent, the raw rate is kept).
- [ ] **Check:** `cargo test`, `cargo clippy` and `cargo fmt --check` pass, the reader returns the expected songs from the script's database, and one cover loads in the running app.

### 2. Shared score module in `@dtx/common`

- [ ] Add the `./score` export with the data shape and calculations, and unit tests for every rule in the spec table.
- [ ] Add the theme stylesheet, the fonts, the icons (about 400 px, WebP) and the EN and JP labels.
- [ ] Build Overview, Songs, Song and Skill 50 from the mockup, including the empty, not played, failed, no cover and no meter states.
- [ ] Add component tests for search, sorting, navigation and difficulty selection.
- [ ] **Check:** `test` and `check` pass for `@dtx/common`, and nothing in the module uses a desktop theme class.

### 3. Desktop data and cloud

- [ ] Add `scoreSource`: merge copies, match to the songs in `simFileStore`, build the shared shape. Unit test each matching rule and each merge rule in the spec, and level decoding through to skill (raw 80 and 800 are 8.00, 78 with 33 is 8.13).
- [ ] Save choices (a cloud song or "Leave unlinked") by account, title and artist. Test account A, then B, then A with different choices, and a chosen song that was deleted.
- [ ] Test that replacing the loaded cloud songs, with one renamed and one deleted, removes the old chart ids from the upload.
- [ ] Move the upload code into `scoreUpload` without changing its batching or messages. Move the upload tests from `Scores.test.ts` to `scoreUpload.test.ts` (payload, batches, retries, partial success, skipped and duplicate charts).
- [ ] **Check:** `test` and `check` pass for `dtx-desktop`.

### 4. Desktop page and clean up

- [ ] Rewrite `Scores.svelte` around the shared pages: choose `songs.db`, re-read, and Upload with the linked count in the header.
- [ ] Add the link dialog to the song page: search the loaded cloud songs, "Leave unlinked" and "Use automatic matching".
- [ ] Open the page without sign-in in `NavRail` and `AppShell`, and update their tests.
- [ ] Rewrite `Scores.test.ts` for loading, choosing a database, errors, linking and signed-out use. Drop its tests for paging, collapsing and link restoring.
- [ ] Delete `ScoreSongCard`, `ScoreChartRow` and `ScoreChartRow.test.ts`, unused labels, and `fetch_cloud_song_charts` with its tests. Keep `CloudSongAutocomplete` and `fetch_cloud_song`, which `SongDetails` uses.
- [ ] **Check:** `test` and `check` pass for `dtx-desktop`, `cargo test` passes, and a search finds no reference to the removed code.

### 5. Desktop E2E

- [ ] Add a `score-pages` WebdriverIO spec for the flows below, using the database from step 1.
- [ ] **Check:** the full acceptance list below, then lint and format for the repository.

## E2E acceptance criteria (MCP)

An agent runs every check on one platform (Linux). Screenshots go in the PR description and are not committed.

**Automated flows (`score-pages` spec)**

- [ ] Signed out, the Score page opens and all four pages can be reached. No cloud control is shown.
- [ ] Overview shows the expected skill, medal levels and counts, and bar counts for the fixture.
- [ ] Songs shows one row for the two copies. Search finds a song by title and by artist, and every column sorts.
- [ ] The Song page shows the values of the selected difficulty, the clear meter when there is one, and the "Not played" and "Failed" states.
- [ ] Skill 50 is in order, and its total equals the one on Overview.
- [ ] The chart played only at another speed shows as not played, and both guitar-only charts are blank.
- [ ] A cover from disk loads, and a song without one shows the placeholder.
- [ ] Signed in with stubbed cloud songs, an exact match is linked, an unclear one is not, a manual link survives a restart, and Upload sends the kept records of linked songs only.
- [ ] After "Leave unlinked" on an automatic match and a restart, the song is still unlinked and Upload sends the other songs without it.
- [ ] With the cloud request failing, all four pages still work.

**Visual parity (Tauri MCP bridge)**

- [ ] Build a temporary `songs.db` from the data inside `score-page-mockup.html` with the same script. It holds private scores, so do not commit it.
- [ ] Capture the four pages at 1440×900 in English and compare them with mockups 01 to 04: layout, colours, icons, type and spacing. Fix visible differences.
- [ ] Start the app with `LC_ALL=ja_JP.UTF-8`, capture the same pages in Japanese and compare them with the mockup's Japanese mode. No text is cut off or left in English.
- [ ] At the 640×560 minimum window size, the pages stay usable without horizontal page scrolling.
- [ ] The Overview numbers equal the mockup's: skill 7,613.53, clear 9.90 with 447 songs, full combo 8.20 with 17 songs, no excellent.

**Real DTXManiaCX database**

This check is separate from mockup parity, because both checks above use databases written by our own script.

- [ ] In a sandboxed DTXManiaCX driven through its game API, scan a few songs with covers, finish one chart at 1.00x, and finish another at a different speed.
- [ ] Open that `songs.db` unmodified in the desktop app and visit all four pages. Rate, rank, score, max combo, clear meter and cover of the played chart match what the game shows, and the other-speed play is not listed.
- [ ] Record the result in the PR description under its own heading. Do not commit the database.
