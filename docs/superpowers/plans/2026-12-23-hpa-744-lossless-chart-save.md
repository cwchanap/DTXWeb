# HPA-744: Implementation plan

[Design](../specs/2026-12-23-hpa-744-lossless-chart-save-design.md) · [Linear](https://linear.app/cwchanap/issue/HPA-744/dtxwebeditor-save-charts-from-the-desktop-editor-without-losing-data)

- One draft PR for the whole ticket, with one commit per task below.
- Start after [PR 428](https://github.com/cwchanap/DTXWeb/pull/428) merges. The rest of the HPA-1046 stack also touches `filesystem.rs`, `songs.rs`, `lib.rs`, `models.rs` and `desktopHost.ts`, so expect small merge conflicts there.
- Check the file areas in the design against main again before starting.

## Tasks

### 1. Shared reader and encoder (`packages/common`, `packages/dtx-web`)

- [ ] Add the single chart reader on top of `decodeChartText`, and make `DTXFile` use it. Replace the test that expects Shift-JIS first.
- [ ] Read header and sound lines by exact command, with labels, pan and the older command names.
- [ ] Move the Shift-JIS encoder out of `workspaceService` into common.
- [ ] Switch web Import File and workspace import to the shared reader, and delete their own decoding.

### 2. Lossless writer and sound model (`packages/common`, `packages/dtx-web`)

- [ ] Make `toDtxText` patch the source lines as described in the design. Keep the full write for charts without a source.
- [ ] Split `SoundChip` into authored name and lookup path, and rename `position` to `pan` in the model, Sound tab and playback.
- [ ] Update lookups that relied on lowercase names: remote web charts and the web sound library match.
- [ ] Point web Export File, workspace export and MIDI to DTX at the shared writer and encoder.
- [ ] Unit tests: an unedited chart comes back identical, and each kind of edit changes only its own lines. Cover comments, `DTXC_*`, repeated lines for one bar and lane, mixed line endings, `#PATH_WAV`, labels, pan and both encodings.

### 3. Unsaved state, save flow and editor keys (`packages/common`)

- [ ] Add the unsaved flag, and set it from note, chart field and sound edits.
- [ ] Add `editorSession.save(target)`, including the refresh of the stored difficulty.
- [ ] Add the shared typing check and use it in `Editor`, `NoteManager` and the key bindings.
- [ ] Limit the sound picker to the four supported types and 10 MB.
- [ ] Unit tests: a failed save stays unsaved, an edit during a save stays unsaved, playback does not change the flag, and switching difficulty and back gives the saved version.

### 4. Native file access (`packages/dtx-desktop/src-tauri`)

- [ ] Return `.dtx` files as raw bytes.
- [ ] Add the workspace write command, and regenerate the native types.
- [ ] Create `bas.dtx` in New Song.
- [ ] Add the window destroy permission and the macOS Quit item.
- [ ] Rust tests: writing outside the workspace is refused, unsupported types are refused, charts are replaced, existing sounds are not, and `bas.dtx` is created only when the folder has no chart.

### 5. Desktop Save and prompt (`packages/dtx-desktop/src/renderer`)

- [ ] Implement the save target in `DesktopFileProvider`: sound copy, free names, chart write and cache refresh.
- [ ] Add the Save button, unsaved dot and Ctrl+S or Cmd+S.
- [ ] Add the third button to the shared `Modal`, and use one prompt for Back, difficulty switch and window close.

### 6. End-to-end tests

- [ ] Add a desktop editor spec with a fixture song for the checks below, and update `native-filesystem` and `song-creation` for the changed behaviour.
- [ ] Extend the web `editor.spec.ts` with import and export checks.

## E2E acceptance criteria

An agent runs every check. Desktop checks use the WebdriverIO suite (`bun run e2e:desktop`), web checks use Playwright (`bun run e2e`), and file checks compare bytes on disk.

The desktop fixture is a Shift-JIS chart with a Japanese title, comments, `DTXC_*` settings, images, bar lengths, BPM changes, a labelled and panned sound, and a `#PATH_WAV` folder.

**Desktop, one platform**

- [ ] Open the fixture, move one note and save. Only that bar and lane differs from the original file.
- [ ] Change the title to other Japanese text and save. The file is still Shift-JIS and the title reads back correctly.
- [ ] Change the title to Korean text and save. The file is UTF-8 with a byte order mark and reopens correctly.
- [ ] The labelled sound is found and loads. Its label and pan are still there after a save.
- [ ] Add a sound, save and reopen the song. The file is in the `#PATH_WAV` folder and the sound loads.
- [ ] Add a different sound under a name that is already taken. The original file is unchanged and the chart points to the new name.
- [ ] Save, switch difficulty and switch back. The saved version is shown.
- [ ] Make a song with New Song, open it, add notes, save and reopen it. The notes are there.
- [ ] Press Backspace in the Title box and in a number box with notes selected. No note is deleted.
- [ ] With unsaved changes, try Back, difficulty switch and window close. Each shows the prompt, and Save, Don't save and Cancel each do what they say.
- [ ] Delete the song folder on disk, then save. An error is shown and the orange dot stays.

**macOS only**

- [ ] Trigger the app menu's Quit item with unsaved changes. The prompt appears and the app stays open. This runs in the macOS leg of the desktop E2E workflow.

**Web**

- [ ] Import a Shift-JIS chart and a UTF-8 chart. Both show the right Japanese title.
- [ ] Import the Shift-JIS fixture and export it without edits. The download is identical to the original.

**Visual parity**

- [ ] Take screenshots of the context bar in its saved and unsaved states, and of the prompt. Compare them with the ticket mockups for the pink Save button, the orange dot, and the prompt's wording, button order and colours. Ignore the parts of the mockups that belong to later tickets.

**Checks**

- [ ] `check`, `test` and `lint` pass for the changed packages, along with `cargo test`, `cargo fmt --check` and `cargo clippy`.
