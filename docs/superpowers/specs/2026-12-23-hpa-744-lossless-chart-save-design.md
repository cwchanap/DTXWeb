# HPA-744: Save charts from the desktop editor without losing data

- Linear: [HPA-744](https://linear.app/cwchanap/issue/HPA-744/dtxwebeditor-save-charts-from-the-desktop-editor-without-losing-data)
- Baseline: main `6a1b361`
- Depends on: [PR 428](https://github.com/cwchanap/DTXWeb/pull/428), which adds the strict chart decoder and the header-line parser this work reuses. Start after it merges.
- Plan: [2026-12-23-hpa-744-lossless-chart-save.md](../plans/2026-12-23-hpa-744-lossless-chart-save.md)

## Goal and scope

The desktop chart editor cannot save. Adding a button alone would damage charts, because `toDtxText` rebuilds the file from the parts the editor understands and drops everything else. This ticket makes the shared reader and writer lossless, then adds Save on the desktop.

**In scope**

1. One shared reader that decodes Shift-JIS and UTF-8 charts correctly in both apps.
2. A writer that changes only the lines the user edited. It serves desktop Save, web Export File and the web workspace export.
3. Sound lines that keep their path, spelling and label, with Pan in place of Position.
4. Desktop Save: button, Ctrl+S or Cmd+S, unsaved dot, and copying added sounds into the song folder.
5. A "Save changes?" prompt before going back, switching difficulty or closing the app.
6. Editor keys that do nothing while the user types in a field.
7. New Song creates an empty `bas.dtx`, so the song can be opened and charted right away.

**Non-goals**

- The shared editor screen, and the unsaved dot and prompt in dtx-web (HPA-745).
- Undo (HPA-748). Editing a note and editing it back still counts as unsaved.
- Editing bar lengths and BPM changes (HPA-749). Those lines are kept as they are.
- Detecting that another program changed the file, autosave and backups.
- Repairing text that was already damaged in the file.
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
  └── desktop: Save into the song folder     web: Export File, workspace export
```

### Reader (`@dtx/common`)

- All charts go through one function: byte order mark first, then strict UTF-8, then Shift-JIS. It builds on `decodeChartText` from PR 428. Damaged bytes fall back to a tolerant Shift-JIS read, so the chart still opens.
- Web Import File, web workspace import and the desktop drop their own decoding. Desktop native code returns `.dtx` files as raw bytes.
- Header lines are read by exact command name with `parseDtxDirective` from PR 428. Text after `;` is a comment, which for a sound line is its label. `#WAVVOL` and `#WAVPAN` are read as the older names of `#VOLUME` and `#PAN`.

### Writer (`@dtx/common`)

The source text is the base, and the writer patches it:

- **Header and sound lines** are rewritten only when their value differs from what the source line says. A rewritten line keeps the command name it already used. Default values the editor fills in, such as BPM 120, do not count as edits.
- **Note lines** are compared per bar and lane. If nothing changed there, the original lines stay exactly as they are. If something changed, only that bar and lane is rewritten.
- **Everything else** stays in place, including comments, blank lines, `DTXC_*` settings, images, video, bar lengths, BPM changes, line endings and the final newline.
- **New lines** go next to lines of the same kind.
- A chart with no source, such as a new file or a MIDI import, is written in full, as today.

_Trade-off:_ the alternative was to model every DTX command. Patching needs far less code and also protects commands nobody has thought of.

### Encoder (`@dtx/common`)

The existing workspace encoder moves here: Shift-JIS, or UTF-8 with a byte order mark when a character does not fit. Desktop Save, web Export File and the workspace export all use it.

About 370 characters, such as `髙` and `ⅰ`, have two valid Shift-JIS byte forms. The one change to the encoder is to pick the form the web Encoding Standard specifies, by skipping lead bytes ED and EE. A chart that used the other form reads the same after a save, but those bytes change.

### Sounds

- `SoundChip.fileName` becomes the authored name with its original spelling. `SoundChip.path` is the lookup path, which carries the `#PATH_WAV` folder on the desktop and the lowercase key for remote web charts.
- `position` is renamed to `pan` everywhere, from -100 (left) to 100 (right), and saved as `#PAN`.
- The file picker accepts only .wav, .ogg, .mp3 and .xa, up to the 10 MB the desktop app can read back. Other files are refused with a message.

### Unsaved state

A new flag in the shared editor store, separate from `Editor.isDirty`. Note edits, saved chart fields and sound edits set it. Loading, resetting and a successful save clear it. Measure count, grid and playback do not touch it, because they are not in the file. An edit made while a save is running keeps the chart unsaved.

### Save

`editorSession.save(target)` owns the order of steps, and the platform supplies the target. On the desktop, `DesktopFileProvider` implements it:

1. Copy sounds added in the editor into the song folder, or into the `#PATH_WAV` folder.
2. Write the chart.
3. Refresh `level.dtx` and the working chart's source lines from the saved text, then clear the unsaved flag.

If any step fails, the chart stays unsaved and the error is shown. Retrying is safe, because sounds that were already copied are recognised and reused.

A copied sound never replaces a different file. If the name is taken by different content, the new sound gets a free name such as `kick_2.wav`.

### Native changes (`src-tauri`)

- One write command, limited to the open workspace and to .dtx plus the four sound types. The caller says whether it may replace an existing file: yes for charts, no for sounds. Charts are replaced atomically, following the existing `native_persistence.rs` pattern, so a crash cannot leave half a chart.
- `create_song_folder` adds `bas.dtx`, with the title and BPM 120, when the new folder has no chart. `SET.def` already lists that name as the BASIC level.
- `core:window:allow-destroy` is added so the app can close after the prompt.

### Desktop UI

- **Save button:** pink icon button at the right of `EditorContextBar`, with an orange dot while there are unsaved changes. The rest of the bar keeps its layout.
- **Prompt:** "Save changes to EXT?" with **Don't save** on the left and **Cancel** and **Save** on the right. It extends the shared `Modal` with an optional third button. Back, difficulty switch and close share this one prompt. Cancel leaves everything as it was, including the difficulty picker.
- **Closing on macOS:** Cmd+Q does not send the window a close request in the Tauri version we use. The default Quit menu item ends the app directly. The app therefore gets its own Quit item that closes the window, so it reaches the same prompt. Quitting from the Dock or by logging out still skips the prompt, because that Tauri version (tao 0.37.1) has no hook for it. This limit is accepted.

### Editor keys

One shared "is the user typing" check covers text, number and editable fields. The Phaser keys, the `NoteManager` copy, cut and paste handlers and the key bindings all use it.

## Mockups

The mockups on the Linear ticket show the editor after all six tickets. This one covers only the Save button with its dot, and the "Save changes to EXT?" prompt.
