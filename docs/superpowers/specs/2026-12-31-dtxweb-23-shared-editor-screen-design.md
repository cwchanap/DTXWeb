# DTXWEB-23: One shared editor screen, design

- **Ticket:** [DTXWEB-23](https://app.plane.so/cwchanap/browse/DTXWEB-23/), One shared editor screen for the desktop app and dtx-web (HPA-745)
- **Baseline:** `main` at `87783a7`, after DTXWEB-22 (lossless save) merged
- **Plan:** [Implementation plan](../plans/2026-12-31-dtxweb-23-shared-editor-screen.md)

## Goal and scope

The two apps share the chart, the scenes and the session, but each has its own screen around them. Every editor feature is therefore styled and wired twice, and dtx-web has no unsaved marker, no leave prompt and no Ctrl+S.

After this PR there is one editor screen in `@dtx/common`. Both apps show it, and the next four editor tickets change one place.

In scope:

- The desktop editor's layout, colours, fonts, side panels, playback bar and prompt move into `@dtx/common`, restyled with icons as in the mockups.
- The desktop's own chart and preview scenes fold into the shared ones.
- dtx-web shows the shared screen, with its File and Workspace menus beside the title and Export where the desktop has Save.
- dtx-web gains the unsaved marker, the leave prompt and Ctrl+S.
- The old dtx-web layout, the duplicate panel styles and the desktop's native image lookup are deleted.

### Non-goals

| Left out                                                                                                                           | Where it belongs    |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Select, Draw, undo and redo buttons, grid stepper in the top bar, right-click menu, new shortcuts                                  | DTXWEB-25 (HPA-748) |
| Bar length, inserting bars, BPM changes                                                                                            | DTXWEB-26 (HPA-749) |
| Drum pictures, a sound per lane, hearing placed notes, backing track and delete in the sound list, play from start, tempo          | DTXWEB-27 (HPA-750) |
| The desktop editor in Chrome at localhost                                                                                          | DTXWEB-24 (HPA-746) |
| Saving to the cloud, recovering unsaved edits after a crash, phone layout, restyling dtx-web's workspace and sound library dialogs | Not planned         |

There are no compatibility layers. The old components, their exports and the `theme` and `compact` options go in the same PR.

## Architecture

```
dtx-desktop                      @dtx/common/editor                 dtx-web
DesktopEditor.svelte   ───▶      EditorScreen            ◀───       editor/+page.svelte
 folder loading                   top bar                            remote chart, import
 folder save target               side panels                        download save target
 Back, window close               chart host (Phaser)                File + Workspace menus
                                  playback bar                       Home, page leave
                                  unsaved prompt
                                       │
                                  editorSession, Editor, Preview (existing)
```

### The shared screen

A new subpath, `@dtx/common/editor`, exports `EditorScreen`. It follows `@dtx/common/score`: a scoped root class, its own CSS variables, and its own font imports. It must not use either app's theme classes, because the two apps define different ones. JetBrains Mono becomes a dependency of `@dtx/common`.

`EditorScreen` owns everything that is the same in both apps:

- The layout, the resizable and collapsible side panel, and the shared component styles.
- The Phaser game: creation, sizing to its container, and teardown before the next mount.
- Ctrl+S or Cmd+S, committing the field being typed in, and the save queue.
- The unsaved marker and the prompt.

### What each app supplies

The ticket names three things: opening a chart, saving it, and the app's own menus. They are plain props, not a class to extend.

| Input                                    | Desktop                           | dtx-web                            |
| ---------------------------------------- | --------------------------------- | ---------------------------------- |
| Charts to pick from, and how to open one | `.dtx` files in the song folder   | Difficulties of the uploaded chart |
| Save target and its wording              | Writes to the song folder, "Save" | Downloads the file, "Export"       |
| Menus (a snippet beside the title)       | None                              | File and Workspace                 |

The app also passes the title, the way out (Back or Home), and one `notify` callback that shows a message in its existing toasts.

`IFileProvider` does not change and stays the way sounds are read. `ChartSaveTarget` stays the way charts are written, with the small changes described under Export.

The screen asks the app for its save target at the start of every save, and never keeps one. The desktop's target remembers the sound folder (`#PATH_WAV`) of the chart that was open when it was made, so a kept target would copy one difficulty's new sounds into another's folder.

### One leave check

Today the prompt keeps a list of desktop triggers and where each one goes. That list cannot grow to cover both apps. The screen instead offers one call, `requestLeave(action)`: **run this action, but ask first if there are unsaved changes.** The app passes the action. Save runs it only if the newest save succeeded and nothing was edited since, as today.

The call is exposed to the app around the screen, because window close, hash navigation, page links and the import dialogs all start outside it. It first commits the field being typed in. Today a title typed just before clicking Back is lost without a question, because only some of the triggers commit it.

| App     | Actions that go through the check                       |
| ------- | ------------------------------------------------------- |
| Both    | Switching difficulty, leaving with Back or Home         |
| Desktop | Hash navigation, closing the window                     |
| dtx-web | New, Import File, Switch DTX, the browser's Back button |

Import Folder and choosing a workspace do not replace the open chart, so they do not ask.

Import File and Switch DTX ask after the choice is made, just before the chart opens. The file dialog then always opens straight from the click, and cancelling a dialog asks nothing. The Switch DTX dialog hands its choice (the workspace and the file's full path) to the page and closes first, so two dialogs never stack.

The page then owns the rest of the switch, because closing the dialog cancels the work it does today. The order is: read the file, drop it if a newer choice was made, ask, open the chart, and wait until the editor has accepted it. Only then do the workspace's sounds, the active file and the address change. Import File also waits for that before it changes the address. After Cancel or a failed import, the sounds, the active file and the address are what they were.

Moving to another dtx-web page, including with the browser's Back button, is held back, checked, and then followed. Navigation that the editor starts itself is not checked a second time.

Closing or reloading a browser tab can only show the browser's own prompt. dtx-web uses that there, and it also counts a field still being typed in.

### Export as dtx-web's save

dtx-web supplies a save target that downloads the file. Export then uses the same session save as the desktop, which clears the marker and keeps edits made during the save marked as unsaved. Two rules in the session need a decision:

| Case                        | Today                                                        | Decision                                                                                                                 |
| --------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| New blank chart             | The session refuses to save it, because it has no file entry | New in dtx-web opens a normal one-chart session, so it can be exported. The desktop's empty folder stays unsaveable      |
| Chart with unreadable bytes | Save refuses, Export warns and continues                     | The target says whether it replaces the original file. The desktop still refuses. dtx-web warns and downloads a new file |

This changes the contract between the session and a save target:

- A target declares whether it **replaces the original file**. If it does not, the chart keeps its "unreadable bytes" mark after a save, because the original is still damaged.
- The target receives the chart's title as it was when the save started. Reading the live title could name the file after a later edit or another chart.
- Copying added sounds becomes optional. A download has no folder to copy them to.
- A save returns its warnings (unreadable bytes, merged notes), and the screen shows them through `notify`. The button, the shortcut and the prompt then all warn the same way.

A chart without notes opens with 10 measures. Without this, a new chart would keep the measure count of the chart before it.

Exported files are the same as today's exports: named after the chart title, written as Shift-JIS when the text fits and as UTF-8 with a byte-order mark otherwise. An unedited Shift-JIS chart therefore comes out byte-identical. An unedited UTF-8 chart keeps its text, but its bytes can change, because the original bytes are not stored. The browser does not report whether a download was kept, so the marker clears once the download starts.

The top bar button is the only export control for the chart, so "Export File" leaves the File menu. "Export Workspace" stays.

### Uploaded charts in dtx-web

Today the File and Workspace menus disappear when an uploaded chart is open. With one layout they stay visible, and Export works for uploaded charts too, because Ctrl+S and the prompt both offer it. Uploaded charts can already be downloaded by anyone who can open them. Their sound list stays as limited as it is today: no adding, replacing or removing files. Only the old table layout enforces that for the rows, so the kept panel takes an explicit "sound files can be edited" option for both the add button and the rows.

The same option disables "Refresh Sound Library Links" in the Workspace menu. It attaches local files by name, and playback prefers those over the uploaded sounds. Managing the sound library stays available. The option follows the chart that is open, not the address.

Opening a local chart from an uploaded one, by Import File or Switch DTX, moves the address to `/editor`, as New already does. All three **replace** the uploaded chart's history entry. The editor page is reused between the two addresses and loads an uploaded chart only when it first appears, so a kept entry would let Back show the old address over the new chart. Back now leaves the editor and goes through the leave check.

### Scenes

The desktop overrides become the shared behaviour: lanes that fit the available width, measure numbers in the left margin, readable note numbers, and the desktop's colours and font. `DesktopEditorScene` and `DesktopPreview` are deleted, along with dtx-web's fixed 960×1080 canvas.

Two things that the screen needs do not exist in the scenes yet, and both have to hold for the last bar and for a paused preview:

- **Current bar.** The chart reports the bar at the bottom of the view as it scrolls. The playback bar shows it in a field, and typing a number there goes to that bar. This replaces the panel's "Go to measure" field. Today the chart stops scrolling when its top reaches the top of the view, so the last bars can never be the current one and Play starts too early. Scrolling now ends with the last bar at the bottom. Reporting, going to a bar and Play share one calculation.
- **Resizing.** Today the canvas keeps the size it had when it was created. The chart now follows its container when the window or the side panel changes, and stays at the same bar. During playback the new size applies once playback stops. Stop keeps the preview paused and Play resumes it without redrawing, so the paused preview must be redrawn at the new size too.

Skin images already ship with both apps under `/skin`, so the shared preview loads them by address in both. The desktop's `get_skin_asset` command, its Rust helpers and the second bundled copy of the skin are removed.

## Screen

The mockups show the editor after all six tickets. This table is the part this PR delivers.

| Area             | This PR                                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Top bar          | Back or Home, song title, dtx-web's two menus, shortcut list, difficulty (when there is more than one), Save or Export with the orange dot             |
| Chart info panel | Title, artist, comment, BPM, level and measures with icons. The grid buttons stay here as one row until DTXWEB-25 moves them up                        |
| Sounds panel     | Add button in the heading. A row has the number, play, name and an expand arrow. The open row has label, volume, pan, key, choose file and remove file |
| Playback bar     | Play or Stop from the current bar, speed, backing track on or off, BPM, current bar (type to go there) and total, zoom                                 |
| Prompt           | "Save changes to EXT?" with Don't save, Cancel and Save. dtx-web says Export                                                                           |
| Shortcut list    | Today's shortcuts, taken from dtx-web's tips panel. DTXWEB-25 extends it                                                                               |

The separate Playback panel is gone, because the playback bar now holds its controls. "Speed" keeps its present meaning (how fast the chart scrolls) and its present range.

Every icon button has a tooltip with its name and shortcut, and the same accessible name. Words stay where an icon would be a guess: song and sound names, values, lane names, menu items, the shortcut list and the prompt.

At the desktop's 640×560 minimum size, the side panel overlays the chart, as it does today.

## Trade-offs

- **Props instead of a platform interface.** Two apps and a handful of inputs do not need a class or a registry. DTXWEB-24 can reuse the desktop wrapper with a different folder reader.
- **Own CSS variables instead of a shared Tailwind theme.** This repeats a few colours that the desktop theme also has, but the screen cannot drift when an app theme changes.
- **One large PR.** Moving the screen without moving dtx-web would leave three versions to maintain. The deletions pay for much of the size.
- **dtx-web's dialogs keep their look.** They work on top of the new screen, and restyling them adds nothing to the next tickets.

## Mockups

On the ticket: `desktop-edit.png`, `browser-edit.png` and `dialogs.png` (only the unsaved prompt and the shortcut list apply here), plus a link to `editor-mockup.html`.
