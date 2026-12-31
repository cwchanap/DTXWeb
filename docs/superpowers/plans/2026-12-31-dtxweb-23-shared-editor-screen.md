# DTXWEB-23: One shared editor screen, implementation plan

[Plane DTXWEB-23](https://app.plane.so/cwchanap/browse/DTXWEB-23/) · [Design spec](../specs/2026-12-31-dtxweb-23-shared-editor-screen-design.md)

One PR, with one commit per step. Each step ends with its own check, which must pass before the next step starts.

**Inputs on the ticket:** mockups `desktop-edit.png`, `browser-edit.png`, `dialogs.png`, and `editor-mockup.html`. They show the editor after all six tickets. The "Screen" table in the spec lists the part that belongs here.

## Implementation

### 1. One set of scenes

- [ ] Fold the desktop chart and preview overrides into the shared `Editor` and `Preview` scenes, and move their tests along.
- [ ] Load the skin by address in both apps. Delete `DesktopEditorScene`, `DesktopPreview`, `getSkinAsset`, the `get_skin_asset` command with its helpers and tests, and the extra skin copy in the Tauri bundle.
- [ ] **Check:** `test` and `check` pass for `@dtx/common` and `dtx-desktop`, `cargo test`, `cargo clippy` and `cargo fmt --check` pass, and the desktop preview shows its pads and notes.

### 2. Session rules for Export

- [ ] Let a save target say whether it replaces the original file. Refuse charts with unreadable bytes only when it does.
- [ ] Make a new blank chart in dtx-web a one-chart session that can be saved. Keep the desktop's empty folder unsaveable.
- [ ] Add dtx-web's download target on top of the existing chart encoder, keeping today's file name and bytes. The MIDI to DTX tool keeps working.
- [ ] Unit test both rules, the cleared marker, an edit made during an export, and a sound added before an export.
- [ ] **Check:** `test` and `check` pass for `@dtx/common` and `dtx-web`.

### 3. Shared screen

- [ ] Add the `@dtx/common/editor` export with its stylesheet and fonts, using no theme class from either app.
- [ ] Move the layout, side panel, Phaser lifecycle, save handling, field commit and prompt out of `DesktopEditor`. Replace the prompt's trigger list with the single leave check.
- [ ] Rebuild the top bar, both panels, the playback bar and the shortcut list from the mockup, within the spec's "Screen" table. Keep one version of each panel.
- [ ] Keep the test ids and accessible names that the desktop E2E specs use, unless the control itself changed.
- [ ] Keep the desktop's test hook for reading the chart scene, and turn it on for dtx-web's E2E build too. Neither release build contains it.
- [ ] Move the matching desktop component tests, and add tests for the leave check, the Save and Export wording, and a tooltip and accessible name on every icon button.
- [ ] **Check:** `test` and `check` pass for `@dtx/common`.

### 4. Desktop on the shared screen

- [ ] Reduce `DesktopEditor` to folder loading, the folder save target, Back, hash navigation and window close.
- [ ] Delete the desktop's own bar, dock, transport and `editor.css`.
- [ ] Update the desktop E2E specs for the controls that changed.
- [ ] **Check:** `test` and `check` pass for `dtx-desktop`, and the `save-chart` and `exit` E2E specs pass.

### 5. dtx-web on the shared screen

- [ ] Show the shared screen full size on `/editor`, without the page padding and decoration of the game layout.
- [ ] Turn File and Workspace into icon menus beside the title, also for uploaded charts. Drop "Export File" from the menu. Keep the workspace, sound library, Switch DTX and Export Workspace dialogs.
- [ ] Send New, Import File, Switch DTX, difficulty changes, Home and links through the leave check. Use the browser's own prompt for closing or reloading the tab.
- [ ] Delete `EditorNavigation`, `EditorTabs`, `EditorTips`, `DifficultyModal`, `NewFileModal`, the old game wrapper and its config, and anything only they used.
- [ ] Update `editor.spec.ts` for the new controls without weakening what it asserts, and add the flows below.
- [ ] **Check:** `test` and `check` pass for `dtx-web`, `editor.spec.ts` passes, and a search finds no reference to the removed code.

### 6. Final run

- [ ] Run the full acceptance list below, then unit tests, type checks, lint and format for the repository.
- [ ] Update `CLAUDE.md` where it describes the scenes and the package exports.

## E2E acceptance criteria (MCP)

An agent runs every check. dtx-web runs in Chromium through Playwright. The desktop app runs on Linux only, through WebdriverIO and the Tauri MCP bridge. Screenshots go in the PR description and are not committed.

**dtx-web (`editor.spec.ts`)**

- [ ] The seven existing editor tests pass on the new screen: empty chart, uploaded chart, switching difficulty, importing, Japanese titles, byte-identical export, and export with an added sound.
- [ ] Editing the title shows the unsaved dot. Ctrl+S downloads a file with the new title and clears the dot.
- [ ] With an unsaved edit, each of New, Import File, Switch DTX, a difficulty change and Home asks first. Cancel keeps the chart and the edit, "Don't export" continues without a download, and Export downloads and then continues.
- [ ] Without an unsaved edit, none of them asks.
- [ ] Reloading the tab with an unsaved edit raises the browser's leave prompt, and without one it does not.
- [ ] A new blank chart with one placed note exports, and the file opens again with that note.
- [ ] A chart with unreadable bytes warns and still exports.
- [ ] An uploaded chart shows both menus and can be exported, and its sounds cannot be added or replaced.
- [ ] A folder import, Switch DTX, the sound library and Export Workspace still work from the menus.

**Desktop (WebdriverIO)**

- [ ] The `save-chart`, `window-close-save`, `window-close-dont-save`, `quit-menu` and `shell-navigation` specs pass.
- [ ] A preview starts, draws the skin's pads and notes, and stops, in the built app without the native image lookup.

**Same result in both apps**

- [ ] The same chart opened in both apps gets the same edits: title, one placed note, one deleted note and one sound volume. The saved and exported files are byte-identical.

**Visual parity**

- [ ] Capture both apps at 1440×900 with the same chart and compare them with `desktop-edit.png` and `browser-edit.png`: layout, colours, icons, type and spacing. Differences are allowed only for controls that the spec assigns to later tickets.
- [ ] Compare the two apps' captures with each other. Only the way out, the two menus and Save or Export differ.
- [ ] Compare the unsaved prompt and the shortcut list with `dialogs.png` in both apps.
- [ ] At 640×560 on the desktop and 1280×720 in the browser, every control is reachable and nothing is cut off or overlapping.
- [ ] In dtx-web, each dialog and open menu shows above the editor screen.
