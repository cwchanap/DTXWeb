# HPA-744: Save charts from the desktop editor without losing data

- Linear: [HPA-744](https://linear.app/cwchanap/issue/HPA-744/dtxwebeditor-save-charts-from-the-desktop-editor-without-losing-data)
- Baseline: main `6a1b361`
- Depends on: [PR 428](https://github.com/cwchanap/DTXWeb/pull/428), which adds the strict chart decoder and the header-line parser this work reuses. Start after it merges.
- Plan: [2026-12-23-hpa-744-lossless-chart-save.md](../plans/2026-12-23-hpa-744-lossless-chart-save.md)

## Goal and scope

The desktop chart editor cannot save. Adding a button alone would damage charts, because `toDtxText` rebuilds the file from the parts the editor understands and drops everything else. This ticket makes the shared reader and writer lossless, then adds Save on the desktop.

**In scope**

1. One shared reader that decodes Shift-JIS and UTF-8 charts correctly in both apps.
2. A writer that changes only the lines the user edited. It serves desktop Save, web Export File and MIDI to DTX.
3. Sound lines that keep their path, spelling and label, with Pan in place of Position.
4. Desktop Save: button, Ctrl+S or Cmd+S, unsaved dot, and copying added sounds into the song folder.
5. A "Save changes?" prompt before going back, switching difficulty or closing the app.
6. Editor keys that do nothing while the user types in a field.
7. New Song creates an empty `bas.dtx`, so the song can be opened and charted right away.

**Non-goals**

- The shared editor screen, and the unsaved dot and prompt in dtx-web (HPA-745).
- Undo (HPA-748). Editing a note and editing it back still counts as unsaved.
- New tools for editing bar lengths and BPM values (HPA-749). Bar length and `#BPMxx` lines are kept as they are.
- Detecting that another program changed the file, autosave and backups.
- Repairing text that was already damaged in the file.
- Decoding in the desktop song library list, which has its own native reader. It already reads what this app writes (Shift-JIS, or UTF-8 with a byte order mark). UTF-8 charts without the mark still list garbled there.
- Migrating `#POSITION`. No player reads it, so it stays in the file as an unknown line.

## Current code (verified on `6a1b361`)

| Where                                           | Today                                                                                     | Problem                                                            |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `common/chart/dtx.ts` reader                    | Tries Shift-JIS first and never checks for a byte order mark. Matches commands by prefix. | UTF-8 titles are garbled, and `#WAVVOL` shows up as a sound.       |
| `common/chart/dtx.ts` writer                    | Rebuilds the whole file                                                                   | Unknown lines are lost and untouched note lines are re-spelled.    |
| `SoundChip`                                     | One lowercased `fileName` is both the authored name and the lookup key                    | Spelling is lost, and a `#PATH_WAV` folder would be written twice. |
| Web `handleFileImport`, `workspaceService`      | Each decodes charts its own way. The workspace export owns the only Shift-JIS encoder.    | Import File garbles Shift-JIS, and Export File writes plain UTF-8. |
| Desktop `filesystem.rs`                         | Decodes `.dtx` natively, Shift-JIS first, and has no write command                        | UTF-8 is garbled before the shared reader sees it.                 |
| `Editor.isDirty`                                | Means "playback needs a refresh", and playing clears it                                   | It cannot serve as the unsaved marker.                             |
| `editorSession`                                 | Keeps a parsed copy of each difficulty in `level.dtx`                                     | The copy goes stale after a save unless Save refreshes it.         |
| Phaser key bindings and `NoteManager` shortcuts | Most do not check whether a text field has focus                                          | Backspace in the Title box also deletes the selected notes.        |

## Design

```text
bytes ──► chart reader ──► DTXFile (source lines + parsed values)
                                │ edits
bytes ◄── chart encoder ◄── chart writer (patches the source lines)
  │
  └── desktop: Save into the song folder     web: Export File, MIDI to DTX
```

The web workspace export zips the stored chart text and does not use the writer. It only switches to the shared encoder.

### Reader (`@dtx/common`)

- All charts go through one function: byte order mark first, then strict UTF-8, then Shift-JIS. It builds on `decodeChartText` from PR 428. Damaged bytes fall back to a tolerant Shift-JIS read, so the chart still opens. The reader reports that case, and Save then refuses with a message, because writing the chart back would destroy the bytes it could not read.
- Web Import File, web workspace import and the desktop drop their own decoding. Desktop native code returns `.dtx` files as raw bytes.
- Header lines are read by exact command name with `parseDtxDirective` from PR 428. It is extended to return the text after `;` as well, which for a sound line is the label. Its existing callers are unaffected. Note lines drop that text before their pattern is read. Today `0001 ;snare` is read as five hits. `#WAVVOL` and `#WAVPAN` are read as the older names of `#VOLUME` and `#PAN`.

### Writer (`@dtx/common`)

The source text is the base, and the writer patches it. `DTXFile` keeps the raw source text with its line endings. `lines` stays available to current readers.

The writer takes the current notes and the current sounds as inputs. Today the Sound tab edits `store.currentSoundChip` while the writer reads `DTXFile.soundChips`, so an added sound would never be saved.

Patch rules:

- **Header and sound lines** are rewritten only when their value differs from what the source line says. A rewritten line keeps its command name and its trailing `;` comment. Default values the editor fills in, such as BPM 120, do not count as edits.
- **Volume and pan set back to the default** (100 and 0) are written into the existing line. If the chart has no such line, none is added.
- **A sound whose file was removed** keeps its `#WAV` line with an empty file name, so its number and label survive.
- **Note lines** are compared per bar and lane, and only for the lanes the editor shows: BGM, the drum lanes and the BPM lane (`08`). The BPM lane is included because the editor already lets users add and delete notes there. If nothing changed there, the original lines stay exactly as they are. If something changed, only that bar and lane is rewritten, or removed when its last note was deleted. A rewritten line keeps its comment.
- **Exact positions:** a rewritten bar and lane is read back and must hold the same notes at the same positions. Hits that do not fit one line exactly, such as a 1/13 and a 1/64 hit, are split over several lines, which DTX allows. If that still does not match, the save stops with an error before anything is written.
- **Everything else** stays in place, including comments, blank lines, `DTXC_*` settings, images, video, guitar and bass lanes, bar lengths, `#BPMxx` definitions, line endings and the final newline.
- **New lines** go next to lines of the same kind.
- A chart with no source, such as a new file or a MIDI import, is written in full, as today.

_Trade-off:_ the alternative was to model every DTX command. Patching needs far less code and also protects commands nobody has thought of.

### Encoder (`@dtx/common`)

The existing workspace encoder moves here: Shift-JIS, or UTF-8 with a byte order mark when a character does not fit. Desktop Save, web Export File, MIDI to DTX and the workspace export all use it.

About 370 characters, such as `髙` and `ⅰ`, have two valid Shift-JIS byte forms. The encoder picks the form the web Encoding Standard specifies, by skipping lead bytes ED and EE. A chart that used the other form reads the same after a save, but those bytes change.

The encoder also reads its own output back with the shared reader, and uses UTF-8 with a byte order mark if the text differs. A few short Shift-JIS texts are also valid UTF-8: `ﾂｱ` has the same bytes as `±`. An existing file with only such text cannot be told apart, and that limit is accepted.

### Sounds

- `SoundChip.fileName` becomes the authored name with its original spelling. `SoundChip.path` is the lookup path, which carries the `#PATH_WAV` folder on the desktop and is lowercase on the web, because uploaded samples and workspace files are stored under lowercase names. `parseSoundChips` sets it, so the public preview page gets it too. For a chart in a sub-folder, `editorSession` puts the folder in front of this path instead of rebuilding it from the file name. Every lookup uses `path`, including the preview audio engine, which uses `fileName` today.
- `position` is renamed to `pan` everywhere, from -100 (left) to 100 (right), and saved as `#PAN`.
- A new sound takes the first free number from `01` to `ZZ`. Today it takes the highest plus one, which breaks after `ZZ`. When all are used, the editor says so and adds nothing.
- The file picker accepts only .wav, .ogg, .mp3 and .xa, up to the 10 MB the desktop app can read back. Other files are refused with a message.

### Unsaved state

`editorSession` counts edits and remembers the count at the last save. The chart is unsaved while the two differ, and the session state exposes that as `hasUnsavedChanges`. A save records the count from when it started, so an edit made during a save keeps the chart unsaved. A plain true or false flag could not do that. This is separate from `Editor.isDirty`.

Note edits, saved chart fields and sound edits report themselves through one `markUnsaved()` call. Loading and resetting start clean, and a failed import restores the earlier counts along with the chart. Measure count, grid, key bindings and playback do not count, because they are not in the file.

Two tabs need explicit edit handlers for this. `MainTab` writes every field back to the store on each load, which would look like an edit. `SoundTab` changes labels, volume and position in place without telling the store.

### Save

`editorSession.save(target)` owns the order of steps, and the platform supplies the target. On the desktop, `DesktopFileProvider` implements it:

1. Copy sounds added in the editor into the song folder, or into the `#PATH_WAV` folder.
2. Write the chart.
3. Refresh `level.dtx` and the working chart's source lines from the saved text, then mark that edit count as saved.

A save works on a copy of the fields, notes and sounds taken when it starts, and step 3 uses exactly the text that was written. Edits made meanwhile stay in the editor and stay unsaved. If a copied sound had to be renamed, the new name is applied only if that sound still has the same file.

Only one save runs at a time. Pressing Save during a save runs another one right after it, so an older version can never replace a newer one.

If any step fails, the chart stays unsaved and the error is shown. Retrying is safe, because sounds that were already copied are recognised and reused.

A copied sound never replaces a different file. If the name is taken by different content, the new sound gets a free name such as `kick_2.wav`. Each candidate name is compared by content before moving to the next one, so a retry reuses the earlier copy instead of adding `kick_3.wav`.

### Native changes (`src-tauri`)

- One write command, limited to the open workspace and to .dtx plus the four sound types. The caller says whether it may replace an existing file: yes for charts, no for sounds. An existing sound is reported as its own result, so the renderer can try another name. The command creates the `#PATH_WAV` folder if it is missing, and checks that new paths stay inside the workspace. It applies the same size limits as reading, 1 MiB for charts and 10 MB for sounds, before it touches the existing file.
- Charts are replaced atomically, so a crash cannot leave half a chart. This reuses only the file replacement step from `native_persistence.rs`. The rest of that module makes files and folders private to the user, which is wrong for song folders.
- `create_song_folder` adds `bas.dtx`, with the title, BPM 120 and level 10 (shown as 1.00), when the new folder has no chart. The level matters because the library hides difficulties without one. The file uses the same encoding rules as Save, including the read-back check. `SET.def` already lists that name as the BASIC level.
- `core:window:allow-destroy` is added so the app can close after the prompt.

### Desktop UI

- **Save button:** pink icon button at the right of `EditorContextBar`, with an orange dot while there are unsaved changes. The rest of the bar keeps its layout.
- **Prompt:** "Save changes to EXT?" with **Don't save** on the left and **Cancel** and **Save** on the right. Back, difficulty switch and close share this one prompt. After Save, the app leaves only if that chart is still open and has no newer edits. Otherwise the prompt stays. Cancel, Escape and the close button leave everything as it was, and the difficulty picker goes back to the current chart.
- **Shared `Modal`:** gets a dark theme and an optional footer, both of which the prompt uses. It is light only today and does not match the desktop app. Later editor popups can use the same two options.
- **Closing on macOS:** Cmd+Q does not send the window a close request in the Tauri version we use. The default Quit menu item ends the app directly. The app therefore keeps Tauri's default menu and swaps only the Quit item for its own, which closes the window and reaches the same prompt. Keeping the rest of the menu matters, because the Edit menu provides copy and paste in text fields. Quitting from the Dock or by logging out still skips the prompt, because that Tauri version (tao 0.37.1) has no hook for it. This limit is accepted.

### Editor keys

One shared "is the user typing" check covers text, number and editable fields. The Phaser keys, the `NoteManager` copy, cut and paste handlers and the key bindings all use it.

## Mockups

The mockups on the Linear ticket show the editor after all six tickets. This one covers only the Save button with its dot, and the "Save changes to EXT?" prompt.
