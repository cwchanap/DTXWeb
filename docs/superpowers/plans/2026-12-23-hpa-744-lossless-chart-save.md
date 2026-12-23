# HPA-744: Implementation plan

[Design](../specs/2026-12-23-hpa-744-lossless-chart-save-design.md) · [Linear](https://linear.app/cwchanap/issue/HPA-744/dtxwebeditor-save-charts-from-the-desktop-editor-without-losing-data)

- One draft PR for the whole ticket, with one commit per task below.
- Start after [PR 428](https://github.com/cwchanap/DTXWeb/pull/428) merges. The rest of the HPA-1046 stack also touches `filesystem.rs`, `songs.rs`, `lib.rs`, `models.rs` and `desktopHost.ts`, so expect small merge conflicts there.
- Check the file areas in the design against main again before starting.

## Tasks

### Task 1: Shared reader and encoder (`packages/common`, `packages/dtx-web`)

- [ ] Add the single chart reader on top of `decodeChartText`, and make `DTXFile` use it. It reports when damaged bytes were read tolerantly. Replace the test that expects Shift-JIS first.
- [ ] Extend `parseDtxDirective` to return the comment, and read header and sound lines by exact command, with labels, pan and the older command names.
- [ ] Move the Shift-JIS encoder out of `workspaceService` into common with the read-back check, and switch the workspace export to it.
- [ ] Switch web Import File and workspace import to the shared reader, and delete their own decoding.
- [ ] Unit tests: byte order mark, UTF-8 without one, Shift-JIS and damaged bytes. Encoding for both outputs, and `ﾂｱ` falling back to UTF-8 with a byte order mark.

### Task 2: Lossless writer and sound model (`packages/common`, `packages/dtx-web`)

- [ ] Keep the raw source text on `DTXFile`, and make `toDtxText` patch it by the design's patch rules. Keep the full write for charts without a source, and keep the source text when the chart is cloned.
- [ ] Drop comments before reading note patterns, and check rewritten bars by reading them back.
- [ ] Pass the current sounds to the writer from the store, for both Save and Export File.
- [ ] Split `SoundChip` into authored name and lookup path, and rename `position` to `pan` in the model, Sound tab and playback.
- [ ] Set the lookup path in `parseSoundChips`, and use it in the preview audio engine, `workspaceService`, `editorSession` and the Sound tab.
- [ ] Make web Export File and MIDI to DTX write through the shared encoder.
- [ ] Unit tests: an unedited chart comes back identical, and each kind of edit changes only its own lines. Cover comments, `DTXC_*`, repeated lines for one bar and lane, deleting the last note in a bar, BPM lane edits, untouched BGA and guitar lanes, mixed line endings, `#PATH_WAV`, labels, volume and pan set back to the default, a note line with a comment, and a 1/64 hit added next to a 1/13 hit. Keep the existing merged-cell case.
- [ ] Unit tests: a sound with capital letters in its name loads on the web preview page, in a web workspace, and in the web editor for a chart in a sub-folder. It is looked up in lowercase and exported as written.

### Task 3: Unsaved state, save flow and editor keys (`packages/common`)

- [ ] Track edits and the last saved edit in `editorSession`, with `markUnsaved()` and `hasUnsavedChanges`.
- [ ] Replace the store write-back in `MainTab` and the in-place changes in `SoundTab` with explicit edit handlers. Report note edits from `Editor` and `NoteManager`.
- [ ] Add `editorSession.save(target)`. It saves a copy taken at the start, runs one save at a time, refuses charts with damaged bytes, and refreshes the stored difficulty.
- [ ] Add the shared typing check and use it in `Editor`, `NoteManager` and the key bindings.
- [ ] Give new sounds the first free number from `01` to `ZZ`.
- [ ] Limit the sound picker to the four supported types and 10 MB.
- [ ] Unit tests: a failed save stays unsaved, a failed import restores the earlier state, loading a chart and playback do not mark it unsaved, and switching difficulty and back gives the saved version.
- [ ] Unit test with a delayed write: make a second edit and press Save again while the first write is held. The file ends with the newest version, and the live edits are kept.
- [ ] Unit tests for sound numbers: a chart that already uses `ZZ`, and a full chart.

### Task 4: Native file access (`packages/dtx-desktop/src-tauri`)

- [ ] Return `.dtx` files as raw bytes.
- [ ] Add the workspace write command with normal file permissions, and regenerate the native types.
- [ ] Create `bas.dtx` in New Song, with a level and the same encoding rules as Save.
- [ ] Add the window destroy permission, and swap the macOS Quit item while keeping the rest of the default menu.
- [ ] Add a debug-only E2E command in `e2e.rs` that fires the Quit menu item, because WebDriver cannot click native menus.
- [ ] Rust tests: writing outside the workspace is refused, unsupported types are refused, charts are replaced, existing sounds are reported and left alone, a missing `#PATH_WAV` folder is created, and folder permissions do not change. A chart just under the size limit that grows past it as UTF-8 is refused, and the original file survives. `bas.dtx` is created only when the folder has no chart, and a Japanese title in it reads back correctly.

### Task 5: Desktop Save and prompt (`packages/dtx-desktop/src/renderer`)

- [ ] Implement the save target in `DesktopFileProvider`: sound copy, free names, chart write and cache refresh.
- [ ] Add the Save button, unsaved dot and Ctrl+S or Cmd+S.
- [ ] Add the dark theme and footer to the shared `Modal`, and use one prompt for Back, difficulty switch and window close.
- [ ] Unit tests for the save target: free names, reuse of an identical copy after a failed save, and the `#PATH_WAV` folder.
- [ ] Unit tests for the prompt: each choice from each of the three triggers, the difficulty picker returning to the current chart on Cancel, and an edit made while saving keeping the prompt open.

### Task 6: End-to-end tests

- [ ] Add a desktop editor spec with a fixture song for the checks below, and update `native-filesystem` and `song-creation` for the changed behaviour.
- [ ] Extend the web `editor.spec.ts` with import and export checks.

## E2E acceptance criteria

An agent runs every check. Desktop checks use the WebdriverIO suite (`bun run e2e:desktop`), web checks use Playwright (`bun run e2e`), and file checks compare bytes on disk. "Reopen" means loading from disk with a new file provider, so the editor's cache cannot hide a bad save.

The desktop fixture is a Shift-JIS chart with a Japanese title, comments, `DTXC_*` settings, images, bar lengths, BPM changes, a labelled and panned sound, and a `#PATH_WAV` folder.

**Desktop, one platform**

- [ ] Open the fixture, move one note and save. Only that bar and lane differs from the original file.
- [ ] Change the title to other Japanese text and save. The file is still Shift-JIS and the title reads back correctly.
- [ ] Change the title to Korean text and save. The file is UTF-8 with a byte order mark and reopens correctly.
- [ ] The labelled sound is found and loads. Its label and pan are still there after a save.
- [ ] Add a sound, save and reopen the song. The file is in the `#PATH_WAV` folder and the sound loads.
- [ ] Add a different sound under a name that is already taken. The original file is unchanged and the chart points to the new name.
- [ ] Save, switch difficulty and switch back. The saved version is shown.
- [ ] Make a song with New Song and a Japanese title. The library shows the title and a BASIC difficulty. Open it, add notes, save and reopen it. The notes are there.
- [ ] Press Backspace in the Title box and in a number box with notes selected. No note is deleted.
- [ ] With unsaved changes, try Back, difficulty switch and window close. Each shows the prompt, and Save, Don't save and Cancel each do what they say.
- [ ] Open a chart with damaged bytes. It shows, but Save is refused with a message and the file is unchanged.
- [ ] Delete the song folder on disk, then save. An error is shown and the orange dot stays.

**macOS only**

- [ ] Fire the app menu's Quit item through the E2E command with unsaved changes. The prompt appears and the app stays open. The app menu still has its Edit items. This runs in the macOS leg of the desktop E2E workflow.

**Web**

- [ ] Import a Shift-JIS chart and a UTF-8 chart. Both show the right Japanese title.
- [ ] Import the Shift-JIS fixture and export it without edits. The download is identical to the original.
- [ ] Import the Shift-JIS fixture, add a sound in the Sound tab and export it. The new sound line is in the file.
- [ ] Open a chart whose sound names use capital letters on the public preview page. Its sounds load.

**Visual parity**

- [ ] Take screenshots of the context bar in its saved and unsaved states, and of the prompt. Compare them with the ticket mockups for the pink Save button, the orange dot, and the prompt's wording, button order and colours. Ignore the parts of the mockups that belong to later tickets.

**Checks**

- [ ] `check`, `test` and `lint` pass for the changed packages, along with `cargo test`, `cargo fmt --check` and `cargo clippy`.
