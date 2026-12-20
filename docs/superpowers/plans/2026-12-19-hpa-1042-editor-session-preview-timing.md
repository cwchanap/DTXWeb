# HPA-1042: Implementation plan

[Design](../specs/2026-12-19-hpa-1042-editor-session-preview-timing-design.md) · [Linear](https://linear.app/cwchanap/issue/HPA-1042/dtxwebarchitecture-one-editor-session-and-one-preview-timing-model)

- Baseline: main `be8f3614`.
- Ship one PR, which is larger by the ticket's choice. Split it into six commits, each of which passes its own package checks.
- Before coding, search main again for new writers and callers: `git grep -nE "store\.(currentDtxFile|currentSimfile|currentSoundChip|currentDifficulty|currentSimfileID)\.set|NOTE_IMPORT|fetchRemote\(|getCachedMeasureOffset|generateDataHash" -- packages ':!**/*.test.ts'`.

## Task 1: Preview timing (common)

- [ ] `game/scenes/previewCalculations.ts`:
    - Add `editorTimingInput(dtx, { bpm, notes, bpmNotes, measureCount })` as written in the design.
    - The constructor takes `{ cellHeight, cellsPerMeasure }` and starts from `buildChartTiming({ bpm: 120, bpmValueMap: {}, bpmChanges: [], measureLengths: [], measureCount: 0 })`.
    - `update(input: TimingInput)` sets `this.timing = buildChartTiming(input)`, and `getTimeElapsed` returns `this.timing.positionToTime(m, f)`.
    - Delete `generateDataHash` (both the function and the method), `validateCache`, `invalidate`, both caches, `getCachedMeasureOffset`, `BPM_NOTE_ID` and the `PreviewCalculations*` interfaces that are no longer used.
- [ ] `game/scenes/Preview.ts`:
    - `setChartData` computes `const input = editorTimingInput(get(store.currentDtxFile) ?? new DTXFile(), data)`, then sets `this.measureLength = input.measureLengths` and calls `this.calculations.update(input)`. Delete its `parseMeasureLength()` call and the conditional `buildTimingInput` block.
    - `getTotalMeasureOffset` returns `this.calculations.getPositionOffset(measure)`.
    - Update the field initializer to the new constructor.
- [ ] Tests:
    - `previewCalculations.test.ts`: delete the hash and cache cases. Keep the offset and cell-height cases, changed to call `update(input)`.
    - Add a **parity** `describe`. Use an inline DTX with `#BPM:120`, `#BPM01:180`, a channel-08 change halfway through measure 1, channel-02 `0.75` from measure 2, one legacy channel-03 change, and drum notes on lanes 11/12/13 across 5 measures.
    - Build the editor side the way the session and Editor do it: `notes` grouped by lane from `dtx.parseNotes()`, `bpmNotes = dtx.parseBPMChanges()`, and `measureCount` = max measure + 1.
    - Expect `buildChartTiming(editorTimingInput(dtx, …)).measureStartSeconds` to equal `buildNotationChart(dtx).timing.measureStartSeconds`, which is the preview page path. Also expect `positionToTime` for every drum note to agree within `1e-9`.
    - Update `Preview.test.ts` where it stubs the deleted calculation methods.
- [ ] Checks: `bun run --filter=@dtx/common check` and `bun run --filter=@dtx/common test`.

## Task 2: Session and shared fixes (common)

- [ ] `chart/dtx.ts` `parseWithEncodingDetection`: if `/charset=utf-8/i.test(this.file.type)`, return `await this.file.text()` and leave `detectedEncoding` unset. Test this in `dtx.test.ts`: a UTF-8 `File` with type `text/plain;charset=utf-8` and a `#TITLE:テスト` line parses to `title === 'テスト'`. The same bytes without a charset keep today's Shift-JIS-first result.
- [ ] `game/scenes/Editor.ts` `handleNoteImport`: before `this.restart(...)`, add `if (this.scene.isActive(Preview.key) || this.scene.isPaused(Preview.key)) this.scene.stop(Preview.key);`. In `Editor.test.ts`, a `NOTE_IMPORT` while `Preview` is paused stops it.
- [ ] Add `services/editorSession.ts` as specified in the design (state store, `connect`, `open`, `switchDifficulty`, `reset`, `setSoundChips`). Only `editorSession` and its three types are exported.
- [ ] `index.ts`: export `editorSession`, `type ChartLevel`, `type EditorChart`, `type EditorSessionState` and `dedupedFetch` (from `./utils/dedupedFetch`).
- [ ] `__mocks__/@dtx/common.ts`: add `editorSession` with `vi.fn()` methods and a `writable` `state`, and add `dedupedFetch`. Consumer tests assert calls against this mock.
- [ ] `services/editorSession.test.ts` tests through the public API only, using a fake `IFileProvider` set with `setFileProvider`, the real stores and the real `EventBus`:
    - `open` writes the five stores in order: id before chips.
    - `NOTE_IMPORT` is held until `EDITOR_LOADED` and then emitted exactly once with `(notes, bpmNotes)`. `ready` becomes `false` and returns to `true` on the next `EDITOR_LOADED`.
    - A level without `dtx` is read through `getFile(simfileId, fileName)` once. Switching back to it does not read it again.
    - `localSamplePaths: true` prefixes `#PATH_WAV`.
    - `switchDifficulty` emits `STOP_PREVIEW` and sets `isPreviewing` to `false`.
    - A slower first `open` that finishes after a second `open` writes nothing.
    - A provider that returns `undefined` rejects, and the previous chart stays in the stores and in `state.current`.
    - `VALIDATION_ERROR` while an import is in flight restores `ready`.
    - `reset` writes the blank state and queues `([], {}, 10)`.
    - Disconnecting drops a pending import.
- [ ] Checks: the `check` and `test` scripts for `@dtx/common`.

## Task 3: Chip resolution through `IFileProvider`

- [ ] `dtx-web/src/lib/services/webFileProvider.ts`:
    - The constructor takes `(bucketUrl?: string)`.
    - `getFile`: return the `FileManager` hit if there is one. Otherwise, if `simfileId && bucketUrl`, fetch `${bucketUrl}/${simfileId}/${fileName}` with `dedupedFetch`. On `ok`, build a `File`, store it in `FileManager` and return it. Otherwise return `undefined`.
    - `routes/+layout.svelte` passes `PUBLIC_SIMFILE_BUCKET_URL`.
    - Add tests: a remote miss fetches once and the second call is a cache hit; a local key never fetches; a non-OK response returns `undefined`.
- [ ] `common/components/editor/SoundTab.svelte`:
    - `playAudio` resolves a string name as `chip?.file ?? (await getFileProvider().getFile(simfileID ?? null, file)) ?? simfile?.files.find(f => f.name.toLowerCase() === file.toLowerCase())`. Show the existing "Could not load sound file" toast when nothing is found.
    - Remove the `bucketUrl` prop and the `FileManager` import.
    - Replace the `loadLocalFile` callback prop with `editable?: boolean`, which drives the existing New Sound and file-name UI.
    - Update `SoundTab.test.ts`.
- [ ] `dtx-web/.../EditorTabs.svelte`: drop the `bucketUrl` prop and stop passing it. The page stops passing it too. `dtx-desktop/.../EditorDock.svelte`: pass `editable`, and delete `loadLocalFile` and its `getFileProvider` import.
- [ ] `chart/dtx.ts`: delete `SoundChip.fetchRemote` and its tests in `dtx.test.ts`.
- [ ] Checks: the `check` and `test` scripts for `@dtx/common`, `dtx-web` and `dtx-desktop`.

## Task 4: Web shell

- [ ] `routes/(game)/editor/[[simfileID]]/+page.svelte`:
    - On mount, call `editorSession.connect()` and disconnect in `onDestroy`.
    - Remote load: build the `SimFile` as today, then call `editorSession.open({ simfileId, simfile, levels })`. The levels are `simfile.levels`, highest numeric slot first, mapped to `{ label, fileName: dtx.getFileName() ?? String(slot), dtx }`. On error, show the toast and call `createNewFile()` once.
    - `handleFileImport`: `editorSession.open({ levels: [{ label: 'Imported', fileName: file.name, dtx }] })`.
    - `createNewFile`: `editorSession.reset(new DTXFile(), 'New Chart')`, then the existing redirect.
    - `refreshSoundLibraryLinks`: `editorSession.setSoundChips(updatedSoundChips)`.
    - Difficulty modal: `availableLevels = $state.levels.map(l => ({ fileName: l.fileName, label: l.label, isActive: l.fileName === $state.current }))`, and `onSwitchLevel = (f) => editorSession.switchDifficulty(f).then(close)`.
    - `isEditorReady` is derived from `editorSession.state`.
    - Delete `switchToLevel`, `getAvailableLevels`, `switchWorkspaceDTX`, both chip prefetch loops, the `FileManager` import, the `store.currentSimfileID.set` on mount, the `SCENE_READY`/`EDITOR_LOADED`/`NOTE_IMPORT` readiness handlers and every direct store write. Keep the `isPreviewing` and `currentSimfile` subscriptions, which only read.
- [ ] `DifficultyModal.svelte`: `LevelOption` becomes `{ fileName; label; isActive }` and `onSwitchLevel(fileName: string)`.
- [ ] `DTXSwitcherModal.svelte`: call `editorSession.open({ simfile: simFile, levels: [{ label: dtxName.replace(/\.dtx$/i, ''), fileName: dtxPath, dtx: dtxFile }] })`, then `workspaceService.switchDTXFile`, then close. Remove the `onSwitchDTX` prop and the page's binding to it.
- [ ] Tests:
    - Rewrite the page cases in `page.render.test.ts` and `page.test.ts` that asserted store writes, `fetchRemote` or the readiness handlers, so they assert `editorSession` calls instead (`open` arguments, `reset('New Chart')`, `switchDifficulty`, `setSoundChips`). Delete cases that tested only the removed internals.
    - Update `DifficultyModal.test.ts` and `DTXSwitcherModal.test.ts`.
- [ ] Checks: `bun run --filter=dtx-web check`, `bun run --filter=dtx-web test` and `bun run lint`.

## Task 5: Desktop shell

- [ ] `services/desktopFileProvider.ts`: when the read result content is a `string`, build the `File` with type `text/plain;charset=utf-8`. Binary content keeps `getFileType`. Add a test for it in `desktopFileProvider.test.ts`.
- [ ] `components/DesktopEditor.svelte`:
    - In `initializeEditor`, call `editorSession.connect()` before `new Phaser.Game`, and disconnect in the cleanup function.
    - Replace the blank store writes with `editorSession.reset(blank)`.
    - `loadChartFromPath`: keep `desktopHost.listFiles`, the error strings and the priority order. Read `SET.def` with `getFileProvider().getFile(null, setDef.fileName)` and `new SimFile([file]).parseHeader(file)` inside a `try`; a failure gives `null`. Then call `await editorSession.open({ simfile, levels, localSamplePaths: true })`, where the levels are the ordered `.dtx` names with `label = name.replace(/\.dtx$/i, '')`. A rejection sets `chartLoadError = \`Could not load ${name}: ${error}\``.
    - `switchChartDifficulty(name)`: `editorSession.switchDifficulty(name)`, with the same error handling.
    - `EditorContextBar` gets `difficulties={$sessionState.levels.map(l => ({ name: l.fileName }))}` and `currentDtx={$sessionState.current ?? ''}`.
    - `isEditorReady = $sessionState.ready && !$sessionState.loading`.
    - Delete `pendingImport`, `readyEditor`, `editorAwaitingReload`, `importWhenReady`, `handleEditorLoaded`, `handleValidationError`'s editor restore (keep the message and timeout), `readSetDef`, `loadDifficulty`, `loadVersion`, `loadedDtx`, `selectedDtx`, `dtxFiles`, `joinFolderPath`, the `ChartFile`/`ChartImport` types and the imports that become unused (`toBlobPart`, `DTXFile` if unused, `Editor` type).
- [ ] `DesktopEditor.test.ts`:
    - Assert `editorSession.reset`, `open` (level order, `localSamplePaths: true`, a `null` simfile when `SET.def` fails) and `switchDifficulty`.
    - Assert the chart-load error paths.
    - Assert that `connect`/disconnect follow mount and unmount.
    - Delete the handshake tests, which now live in `editorSession.test.ts`.
    - Keep the teardown, sidebar and validation-message tests.
- [ ] Checks: `bun run --filter=dtx-desktop check` and `bun run --filter=dtx-desktop test`.

## Task 6: E2E coverage

- [ ] `packages/e2e-web/editor.spec.ts`: keep both existing tests and add the following.
    - **`switches difficulty on a multi-level remote chart`**:
        - With `page.route`, fulfil `${SIMFILE_BUCKET_URL}/${CHART_D_ID}/set.def` with `#TITLE E2E Multi Level\n#L1LABEL BASIC\n#L1FILE basic.dtx\n#L3LABEL MANIAC\n#L3FILE maniac.dtx`. Proxy `${SIMFILE_BUCKET_URL}/${CHART_D_ID}/*.dtx` to `${API_URL}/local-r2/${CHART_D_ID}/<file>`, which is already seeded with `#DLEVEL` 40 and 60. Cover both URL forms, with and without a trailing slash, as the existing test does.
        - Open `/editor/1004`. Expect `#level-input` to be `60` and, in the Switch Difficulty modal, MANIAC to be disabled and marked "Current".
        - Click BASIC. Expect `#level-input` to be `40`; reopen the modal and expect BASIC to be marked "Current". There must be no "Failed to load chart" toast.
        - Save `test-results/hpa-1042/web-editor-switched.png`.
    - **`imports a local DTX file`**:
        - Open `/editor`, choose File → Import File and use `page.waitForEvent('filechooser')` to pick `fixtures/test-sample.dtx`.
        - Expect `#title-input` to be `Test Sample Song`, the Switch Difficulty button to be absent, and no "Import Error" modal.
        - Save `test-results/hpa-1042/web-editor-imported.png`.
- [ ] `packages/e2e-desktop/support/workspace-fixture.ts`:
    - Add `ext.dtx` to the song folder: `Buffer.concat([Buffer.from('#TITLE:' + fixtureSongTitle + '\n#ARTIST:Integration Test\n#BPM:150\n#DLEVEL:70\n#COMMENT:'), Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]), Buffer.from('\n')])`. The bytes are Shift-JIS for `テスト`.
    - In `specs/native-filesystem.e2e.ts`, add `ext.dtx` to the expected listing.
- [ ] `specs/workspace-library.e2e.ts` `opens a local song in the editor`, after the existing assertions:
    - Expect the difficulty `<select>` value to be `ext.dtx`, `#level-input` to be `70` and `#comment-input` to be `テスト`. This proves the Shift-JIS → native text → provider → `DTXFile` path.
    - Select `basic.dtx`. Expect `#level-input` to be `50` and no "Could not load" text.
    - Save `test-results/hpa-1042/desktop-editor.png` with `browser.saveScreenshot`.

## E2E acceptance (MCP-executed)

An agent runs every check through its tools, with no human step. Web is the main platform. Desktop also runs, because Task 5 changes desktop-only file reading (`DesktopFileProvider` charset, `SET.def`/DTX through the provider).

1. **Reference scan.** `git grep -nE "fetchRemote\(|getCachedMeasureOffset|generateDataHash|importWhenReady|editorAwaitingReload|switchWorkspaceDTX|loadLocalFile" -- packages` returns nothing. `git grep -nE "store\.(currentDtxFile|currentSimfile|currentSoundChip|currentDifficulty|currentSimfileID|editorNotes|measureCount)\.set" -- 'packages/dtx-web/src' 'packages/dtx-desktop/src/renderer/src' ':!**/*.test.ts'` returns nothing. That second scan is the ticket's "neither shell writes the editor stores".
2. **Unit and type checks.** These all pass: `bun run check`, `bun run test` and `bun run lint`. They include the timing parity test (the ticket's second "done when"), the session tests with a fake `IFileProvider` and the charset test.
3. **Web E2E** (Playwright manages the real local Worker, D1 and R2): `bun run e2e:web -- --project=chromium editor.spec.ts preview.spec.ts dtx-file-upload.spec.ts` passes. It covers:
    - a remote load;
    - a multi-level difficulty switch through the session;
    - a local file import;
    - the preview page still rendering, since its timing code is unchanged;
    - the DTX→MIDI converter still parsing uploaded charts after the `DTXFile` charset change (`dtx-file-upload.spec.ts`).
4. **Desktop E2E**: `bun run e2e:desktop` passes. It covers opening a local song, the Shift-JIS comment round-trip and a difficulty switch, and the existing native filesystem and library specs still pass with the extra fixture file.
5. **Screenshot check.** There is no mock-up, because the UI is meant to look unchanged. The agent opens the three PNGs under `test-results/hpa-1042/`. They pass when each shows:
    - the editor grid and lane footer drawn (not a blank canvas; the seeded fixtures carry no note chips);
    - the dock fields matching the asserted values;
    - in the web switched shot, the difficulty modal closed and no error toast;
    - in the desktop shot, the context bar selector showing `basic.dtx`;
    - no clipped, overlapping or missing navigation, tabs or dock controls.

## Risks

- **`__mocks__/@dtx/common.ts` is a Turbo global input.** Changing it reruns every package's unit tests. That is expected; budget for it.
- **The first Play on web now waits for the chip downloads.** Before this change, the page load waited for them instead. The scene's existing `pendingPreviewStart` already holds playback until sounds are ready, and `Preview.test.ts` covers that. No E2E plays the editor preview; adding one is out of scope.
- **The desktop fixture's extra `ext.dtx` affects other specs.** It changes the song folder listing (handled in Task 6). It may also change which DTX the Rust library scan reads for metadata. Its `#TITLE` matches `basic.dtx` so the library title stays the same, and the full desktop suite runs in step 4.
- **`isDirty` now means only "unsaved edits".** Any caller that relied on `setDirty(true)` after an import to force a preview rebuild is now covered by `Editor.handleNoteImport` stopping `Preview`. The search before coding should confirm that no other caller relies on it.
