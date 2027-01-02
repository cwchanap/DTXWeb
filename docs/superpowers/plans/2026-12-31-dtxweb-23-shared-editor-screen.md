# DTXWEB-23: One shared editor screen, implementation plan

[Plane DTXWEB-23](https://app.plane.so/cwchanap/browse/DTXWEB-23/) · [Design spec](../specs/2026-12-31-dtxweb-23-shared-editor-screen-design.md)

One PR, with one commit per step. Each step ends with its own check, which must pass before the next step starts.

**Inputs on the ticket:** mockups `desktop-edit.png`, `browser-edit.png`, `dialogs.png`, and `editor-mockup.html`. They show the editor after all six tickets. The "Screen" table in the spec lists the part that belongs here.

## Implementation

### 1. One set of scenes

- [ ] Fold the desktop chart and preview overrides into the shared `Editor` and `Preview` scenes, and move their tests along. Keep the lane width that fits the window in both.
- [ ] Report the current bar from the chart, let the last bar scroll to the bottom of the view, and use one offset-to-bar calculation for reporting, going to a bar and Play.
- [ ] Make the chart follow its container's size, including a preview that Stop left paused.
- [ ] Unit test going to and playing from the last bar on a tall view, and a resize during Play followed by Stop and Play without an edit.
- [ ] Load the skin by address in both apps. Delete `DesktopEditorScene`, `DesktopPreview`, `getSkinAsset`, the `get_skin_asset` command with its helpers and tests, and the extra skin copy in the Tauri bundle.
- [ ] **Check:** `test` and `check` pass for `@dtx/common` and `dtx-desktop`, `cargo test`, `cargo clippy` and `cargo fmt --check` pass, and a WebdriverIO check on the **built** desktop app shows the preview's pads and notes. The packaged app loads the skin differently from the dev server, so this must pass before step 2.

### 2. Session rules for Export

- [ ] Change the save target contract as the spec describes: whether it replaces the original, the title at the start of the save, optional sound copying, and returned warnings. Update the desktop's provider and its caller to the new contract in this step.
- [ ] Refuse charts with unreadable bytes only when the target replaces the original. Otherwise keep the mark after the save.
- [ ] Make a new blank chart in dtx-web a one-chart session that can be saved. Keep the desktop's empty folder unsaveable. Open any chart without notes with 10 measures.
- [ ] Add dtx-web's download target on top of the existing chart encoder and browser download helper, giving the same file name and bytes as today's export. The MIDI to DTX tool keeps working.
- [ ] Unit test the refusal and the kept mark, the returned warnings, the cleared marker, a title edited during an export, a sound added before an export, and a new chart after a 50-measure one.
- [ ] **Check:** `test` and `check` pass for `@dtx/common`, `dtx-desktop` and `dtx-web`.

### 3. Shared screen

- [ ] Add the `@dtx/common/editor` export with its stylesheet and fonts, using no theme class from either app.
- [ ] Bring over the layout, side panel, Phaser lifecycle, save handling, field commit and prompt from `DesktopEditor`. Replace the prompt's trigger list with `requestLeave`, which commits the focused field first and can be called by the app. Ask the app for the save target once per save.
- [ ] Rebuild the top bar, both panels, the playback bar and the shortcut list from the mockup, within the spec's "Screen" table. Build one version of each panel. The sounds panel takes the "sound files can be edited" option and reports through `notify` instead of its own message box.
- [ ] Leave the old panels and their exports in place until step 5, so that both apps still build after every commit.
- [ ] Keep the test ids and accessible names that the desktop E2E specs use, unless the control itself changed.
- [ ] Keep the test hook for reading the chart scene as an option that each app turns on in its own E2E build. The shared package reads no app build flags, and neither release build exposes the hook.
- [ ] Move the matching desktop component tests, and add tests for the leave check, the Save and Export wording, and a tooltip and accessible name on every icon button.
- [ ] **Check:** `test` and `check` pass for `@dtx/common`, `dtx-desktop` and `dtx-web`.

### 4. Desktop on the shared screen

- [ ] Reduce `DesktopEditor` to folder loading, the folder save target, Back, hash navigation and window close.
- [ ] Delete the desktop's own bar, dock, transport and `editor.css`.
- [ ] Update the desktop E2E specs for the controls that changed.
- [ ] **Check:** `test` and `check` pass for `dtx-desktop`, and the `save-chart` and `exit` E2E specs pass.

### 5. dtx-web on the shared screen

- [ ] Show the shared screen full size on `/editor`. Delete the game layout component with its padding, decoration and test. Keep the layout's load file, which turns off server rendering and starts the audio decoder.
- [ ] Turn File and Workspace into icon menus beside the title, also for uploaded charts. Drop "Export File" from the menu. Keep the workspace, sound library, Switch DTX and Export Workspace dialogs.
- [ ] Send New, Import File, Switch DTX, difficulty changes, Home and the browser's Back button through `requestLeave`. Use the browser's own prompt for closing or reloading the tab.
- [ ] Move the whole Switch DTX operation from the dialog to the page, in the order the spec gives, using the page's existing guard against late results. Move the dialog's tests for rejected and overtaken switches with it.
- [ ] Replace the uploaded chart's history entry when New, Import File or Switch DTX opens a local chart.
- [ ] Use one "sound files can be edited" value, taken from the open chart, for the sounds panel and for Refresh Sound Library Links.
- [ ] Delete `EditorNavigation`, `EditorTabs`, `EditorTips`, `DifficultyModal`, `NewFileModal`, and anything only they used. Then delete the old shared panels, their exports, and the old game wrapper and its config.
- [ ] Update `editor.spec.ts` for the new controls without weakening what it asserts, and add the flows below.
- [ ] **Check:** `test` and `check` pass for `dtx-web`, `editor.spec.ts` passes, and a search finds no reference to the removed code.

### 6. Final run

- [ ] Run the full acceptance list below, then unit tests, type checks, lint and format for the repository.
- [ ] Update `CLAUDE.md` where it describes the scenes and the package exports.

## E2E acceptance criteria (MCP)

An agent runs every check. dtx-web runs in Chromium through Playwright. The desktop app runs on Linux only, through WebdriverIO and the Tauri MCP bridge. Screenshots go in the PR description and are not committed.

**dtx-web (`editor.spec.ts`)**

- [ ] The seven existing editor tests pass on the new screen: empty chart, uploaded chart, switching difficulty, importing, Japanese titles, byte-identical export of the Shift-JIS chart, and export with an added sound. An unedited UTF-8 chart exports with the same text.
- [ ] Editing the title shows the unsaved dot. Ctrl+S downloads a file with the new title and clears the dot.
- [ ] With an unsaved edit, each of New, Import File, Switch DTX, a difficulty change and Home asks first. Cancel keeps the chart and the edit, "Don't export" continues without a download, and Export downloads and then continues.
- [ ] A title still being typed, without leaving the field, counts as an unsaved edit for all of them and for a tab reload.
- [ ] With an unsaved edit, the browser's Back button to another dtx-web page asks once, and continuing reaches that page.
- [ ] Without an unsaved edit, none of them asks. Cancelling the file dialog or the Switch DTX dialog never asks.
- [ ] From an uploaded chart, New, Import File and Switch DTX each end at `/editor`. The browser's Back button then leaves the editor instead of returning to the uploaded address. With an unsaved edit, Cancel keeps the local chart's title, difficulty, sound editing and address, and continuing reaches the earlier page.
- [ ] Cancelling a Switch DTX at the prompt, or switching to a file that fails to open, keeps the playing sounds, the active file and the address. Of two quick switches, only the last one opens.
- [ ] Reloading the tab with an unsaved edit raises the browser's leave prompt, and without one it does not.
- [ ] A new blank chart with one placed note exports, and the file opens again with that note. New after a longer chart starts with 10 measures.
- [ ] A chart with unreadable bytes warns and still exports, from the button, Ctrl+S and the prompt, and warns again on the next export.
- [ ] An uploaded chart shows both menus and can be exported, and its sound files cannot be added, replaced or removed. With a different `kick.wav` in the local library, Refresh Sound Library Links is disabled and the preview plays the uploaded sound. The library itself can still be managed.
- [ ] A folder import, Switch DTX, the sound library and Export Workspace still work from the menus.

**Desktop (WebdriverIO)**

- [ ] The `save-chart`, `window-close-save`, `window-close-dont-save` and `shell-navigation` specs pass. `quit-menu` skips itself outside macOS and is not a criterion here, because Quit reaches the same window close check.
- [ ] With two difficulties that use different sound folders, switch from the first to the second, add a sound, save and reopen. The sound is in the second one's folder and plays.
- [ ] A title still being typed raises the prompt on Back, on a difficulty change and on window close.
- [ ] A preview starts, draws the skin's pads and notes, and stops, in the built app without the native image lookup.

**Both apps**

- [ ] The playback bar's current bar follows scrolling, and typing a bar number goes there. Going to the last bar and pressing Play starts at the last bar.
- [ ] Resizing the window and collapsing the side panel redraw the chart to fit, at the same bar. After a resize during playback, Stop and then Play without an edit shows the preview at the new size.
- [ ] The same chart opened in both apps gets the same edits: title, one placed note, one deleted note and one sound volume. The saved and exported files are byte-identical.

**Visual parity**

- [ ] Capture both apps at 1440×900 with the same chart and compare them with `desktop-edit.png` and `browser-edit.png`: layout, colours, icons, type and spacing. Differences are allowed only for controls that the spec assigns to later tickets.
- [ ] Compare the two apps' captures with each other. Only the way out, the two menus and Save or Export differ.
- [ ] Compare the unsaved prompt and the shortcut list with `dialogs.png` in both apps.
- [ ] At 640×560 on the desktop and 1280×720 in the browser, every control is reachable and nothing is cut off or overlapping.
- [ ] In dtx-web, each dialog and open menu shows above the editor screen.
