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
    - The `currentSoundChip` subscriber in `create()` returns early while `this.scene.isPaused()`, so a difficulty switch does not download the new chips into a preview that `NOTE_IMPORT` is about to stop. A chip edit made while paused still reloads on the next Play, because the Editor's chip subscription marks it dirty and `updateData()` → `startPreview()` reloads sounds.
    - `setChartData` computes `const input = editorTimingInput(get(store.currentDtxFile) ?? new DTXFile(), data)`, then calls `this.calculations.update(input)`. Do not copy `input.measureLengths` into `this.measureLength`: playback methods stamp `note.measureLength` from it, and export serializes positions using that stamp. Delete `setChartData`'s `parseMeasureLength()` call and the conditional `buildTimingInput` block.
    - `getTotalMeasureOffset` returns `this.calculations.getPositionOffset(measure)`.
    - Update the field initializer to the new constructor.
- [ ] Tests:
    - `previewCalculations.test.ts`: delete the hash and cache cases. Keep the offset and cell-height cases, changed to call `update(input)`.
    - Add a **parity** `describe`. Use an inline DTX with `#BPM:120`, `#BPM01:180`, a channel-08 change halfway through measure 1, channel-02 `0.75` from measure 2, one legacy channel-03 change, and drum notes on lanes 11/12/13 across 5 measures.
    - Build the editor side the way the session and Editor do it: `notes` grouped by lane from `dtx.parseNotes()`, `bpmNotes = dtx.parseBPMChanges()`, and `measureCount` = max measure + 1.
    - Expect `buildChartTiming(editorTimingInput(dtx, …)).measureStartSeconds` to equal `buildNotationChart(dtx).timing.measureStartSeconds`, which is the preview page path. Also expect `positionToTime` for every drum note to agree within `1e-9`.
    - Update `Preview.test.ts` where it stubs the deleted calculation methods. Add one case: a `currentSoundChip` write while the scene is paused does not call `getFileProvider().getFile`.
- [ ] Checks: `bun run --filter=@dtx/common check` and `bun run --filter=@dtx/common test`.

## Task 2: Session and shared fixes (common)

- [ ] `chart/dtx.ts` `parseWithEncodingDetection`: if `/charset=utf-8/i.test(this.file.type)`, return `await this.file.text()` and leave `detectedEncoding` unset. Test this in `dtx.test.ts`: a UTF-8 `File` with type `text/plain;charset=utf-8` and a `#TITLE:テスト` line parses to `title === 'テスト'`. The same bytes without a charset keep today's Shift-JIS-first result.
- [ ] `chart/dtx.ts`: add `path?: string` to `SoundChip`, the provider lookup path that the session sets. `fileName` stays the authored name that export writes.
- [ ] `chart/dtx.ts` `parseFromText`: add `this.comment = remove_prefix('#COMMENT')` next to `#TITLE`. In `dtx.test.ts`, a `#COMMENT:hello` line parses to `comment === 'hello'` and survives an export → parse round trip.
- [ ] `game/scenes/Editor.ts` `handleNoteImport`: before `this.restart(...)`, add `if (this.scene.isActive(Preview.key) || this.scene.isPaused(Preview.key)) this.scene.stop(Preview.key);`. In `Editor.test.ts`, a `NOTE_IMPORT` while `Preview` is paused stops it.
- [ ] Add `services/editorSession.ts` as specified in the design (state store, `connect`, `open`, `switchDifficulty`, `reset`, `setSoundChips`). Only `editorSession` and its three types are exported.
- [ ] `index.ts`: export `editorSession`, `type ChartLevel`, `type EditorChart`, `type EditorSessionState` and `dedupedFetch` (from `./utils/dedupedFetch`). `normalizeAudioReference` is already exported.
- [ ] `__mocks__/@dtx/common.ts`: add `editorSession` with `vi.fn()` methods (`connect` returns a `vi.fn()` disconnect) and a `writable` `state`, and add `dedupedFetch` and `normalizeAudioReference` if they are missing. Consumer tests assert calls against this mock.
- [ ] `services/editorSession.test.ts` tests through the public API only, using a fake `IFileProvider` set with `setFileProvider`, the real stores and the real `EventBus`:
    - `open` writes the five stores in order: id before chips.
    - `NOTE_IMPORT` is held until `EDITOR_LOADED` and then emitted exactly once with `(notes, bpmNotes)`. `ready` becomes `false` and returns to `true` on the next `EDITOR_LOADED`.
    - A level without `dtx` is read through `getFile(simfileId, fileName)` once. Switching back to it does not read it again.
    - Two levels with different `id`s and the same `fileName` both appear in `state.levels`, and `switchDifficulty(id)` opens each one and sets `state.current` to that `id`.
    - Two levels with `sampleDir` `song` and `other`, both with `#WAV01:kick.wav`, publish chips whose `path` is `song/kick.wav` and `other/kick.wav` while `fileName` stays `kick.wav`. A level without `sampleDir` leaves `path` unset.
    - `open` keeps the previous chart and level list while its first read is in flight. When that read fails, `open` rejects without replacing them, and `open({ initialLevelId })` can retry the same candidate at a readable level.
    - `localSamplePaths: true` prefixes `#PATH_WAV`.
    - `open`/`switchDifficulty` emit `STOP_PREVIEW` and set `isPreviewing` to `false` before the first read.
    - `NOTE_IMPORT_ERROR` rolls back the previous session selection and stores, and the Editor restores its previous note model.
    - A slower first `open` that finishes after a second `open` writes nothing and resolves without rejecting.
    - A provider that returns `undefined` rejects, and the previous chart stays in the stores and in `state.current`.
    - `NOTE_IMPORT_ERROR` while an import is in flight restores `ready`; an unrelated `VALIDATION_ERROR` does not.
    - `level.dtx` stays an immutable reusable source: mutating the editor copy's metadata does not leak into the cache, and switching away and back or remounting a fresh Editor restores the committed metadata.
    - `reset` writes the blank state and queues `([], {}, 10)`.
    - Disconnecting drops a pending import.
- [ ] Checks: the `check` and `test` scripts for `@dtx/common`.

## Task 3: Chip resolution through `IFileProvider`

- [ ] `game/scenes/Preview.ts:326` looks up `soundChip.path ?? soundChip.fileName`. Add a `Preview.test.ts` case: a chip with `path` is requested by its `path`.
- [ ] `chart/simFile.ts`: `fetchRemoteChartFile` returns `{ file, objectKey }`, and both callers (`:145`, `:243`) store `objectKey` on the `DtxLevel`. In `simFile.test.ts`, a chart at `42/song/master.dtx` records that key, and an ambiguous `42/...` reference records whichever candidate answered.

- [ ] `dtx-web/src/lib/services/webFileProvider.ts`:
    - The constructor takes `(bucketUrl?: string)`.
    - The constructor takes `(bucketUrl?: string)` and strips trailing slashes from it.
    - `getFile`: return the `FileManager` hit if there is one. Otherwise, if `simfileId && bucketUrl`:
        - `const normalized = normalizeAudioReference(fileName)`; return `undefined` when it is `null`.
        - Fetch `${bucketUrl}/${simfileId}/${normalized.split('/').map(encodeURIComponent).join('/')}` with `dedupedFetch` inside a `try`. A rejected fetch or a non-OK response returns `undefined`, as the `IFileProvider` contract promises.
        - On `ok`, build a `File` named `fileName`, store it in `FileManager` under the original `fileName` key and return it.
    - `routes/+layout.svelte` passes `PUBLIC_SIMFILE_BUCKET_URL`.
    - Add tests:
        - a remote miss fetches once, and the second call is a cache hit;
        - a local (`null` id) key never fetches;
        - `drums\kick.wav` (one backslash, as in a DTX `#WAV` line) fetches `…/drums/kick.wav`, and `snare#1.wav` fetches `…/snare%231.wav`;
        - `../x.wav` never fetches;
        - a bucket URL with a trailing slash builds a URL with a single slash;
        - a non-OK response and a rejected `fetch` both return `undefined`;
        - `song/kick.wav` and `other/kick.wav` under simfile `42` fetch `…/42/song/kick.wav` and `…/42/other/kick.wav` and are cached under different keys.
- [ ] `common/components/editor/SoundTab.svelte`:
    - `playAudio` resolves a string name as `chip?.file ?? (await getFileProvider().getFile(simfileID ?? null, chip?.path ?? file)) ?? simfile?.files.find(f => f.name.toLowerCase() === file.toLowerCase())`. Show the existing "Could not load sound file" toast when nothing is found.
    - Remove the `bucketUrl` prop and the `FileManager` import.
    - Replace the `loadLocalFile` callback prop with `compact?: boolean`, matching `MainTab`. It gates exactly what `loadLocalFile` gates today: the dock `<ul class="sound-list">` layout instead of the web `<table>`, the `<Plus>` icon with `expandedChip = nextId`, and keeping the picked file name's case in `changeFile`. The New Sound visibility rule (`!(simfileID && hasSimfile)`) stays as it is.
    - Update `SoundTab.test.ts`. Its unit tests stay on a fake provider (set with `setFileProvider`) and assert the `getFile(simfileID, path ?? name)` call.
- [ ] Add one seam test in `dtx-web`, so common does not depend on its consumer: `src/lib/services/webFileProvider.seam.test.ts`. It unmocks `@dtx/common`, `svelte/store` and the FileManager mock for that file, installs a real `WebFileProvider('https://bucket.test/')`, stubs `fetch`, renders `SoundTab` from `@dtx/common/components` with a remote `simfileID` and a chip whose `path` is `song/kick.wav`, and plays it. Expect one fetch of `https://bucket.test/<id>/song/kick.wav` and the audio to play. This covers the deleted prefetch path end to end without an audio Playwright spec.
- [ ] `dtx-web/.../EditorTabs.svelte`: drop the `bucketUrl` prop and stop passing it. The page stops passing it too. `dtx-desktop/.../EditorDock.svelte`: render `<SoundTab simfileID={simfileId} compact />`, and delete `loadLocalFile` and its `getFileProvider` import.
- [ ] Checks: the `check` and `test` scripts for `@dtx/common`, `dtx-web` and `dtx-desktop`.

## Task 4: Web shell

- [ ] `routes/(game)/editor/[[simfileID]]/+page.svelte`:
    - The first statement of `onMount`, before any `await`, is `disconnect = editorSession.connect()`. Call `disconnect()` in `onDestroy`.
    - Remote load: build the `SimFile` as today, then call `editorSession.open({ simfileId, simfile, levels })`. The levels are `simfile.levels`, highest numeric slot first, mapped to `{ id: String(slot), label, fileName: dtx.getFileName() ?? String(slot), dtx, sampleDir }`. `sampleDir` is the directory part of the level's canonical `objectKey` inside the simfile, or `undefined` at the root or when the canonical key escapes the simfile. On error, show the toast and call `createNewFile()` once.
    - Set `destroyed = true` in `onDestroy`. After the `SimFile` preload, and before the toast and `createNewFile()` in `catch`, return when `destroyed`.
    - `handleFileImport`: `editorSession.open({ levels: [{ id: file.name, label: 'Imported', fileName: file.name, dtx }] })`.
    - `createNewFile`: `editorSession.reset(new DTXFile(), 'New Chart')`, then the existing redirect.
    - `refreshSoundLibraryLinks`: `editorSession.setSoundChips(updatedSoundChips)`.
    - Difficulty modal: for a remote chart, `availableLevels = $state.levels.map(l => ({ level: Number(l.id), label: l.label, isActive: l.id === $state.current }))`; for any other chart, `[]`, which matches today's empty modal for a workspace `SimFile`. `onSwitchLevel = (level) => editorSession.switchDifficulty(String(level)).then(close)`.
    - `isEditorReady` is derived from `editorSession.state`.
    - Delete `switchToLevel`, `getAvailableLevels`, `switchWorkspaceDTX`, both chip prefetch loops, the `FileManager` import, the `store.currentSimfileID.set` on mount, the `SCENE_READY`/`EDITOR_LOADED`/`NOTE_IMPORT` readiness handlers and every direct store write. Keep the `isPreviewing` and `currentSimfile` subscriptions, which only read.
- [ ] `DifficultyModal.svelte` and its test do not change. The `Level {slot}` subtitle and the keyed `{#each}` on `level` stay, and slot keys are unique, so duplicate SET.def file references cannot collide.
- [ ] `chart/dtx.ts`: delete `SoundChip.fetchRemote` and its tests in `dtx.test.ts`, now that the page's prefetch loops (its last callers) are gone.
- [ ] `DTXSwitcherModal.svelte`: keep `switchWorkspaceDTX` as the click handler. Bump a local `switchSeq` before `workspaceService.parseDTXFile` and return when it changed after the await. Then call `editorSession.open({ simfile: simFile, levels: [{ id: dtxPath, label: dtxName.replace(/\.dtx$/i, ''), fileName: dtxPath, dtx: dtxFile }] })`, then `workspaceService.switchDTXFile`, then close. Remove the `onSwitchDTX` prop and the page's binding to it.
- [ ] Tests:
    - Rewrite the page cases in `page.render.test.ts` and `page.test.ts` that asserted store writes, `fetchRemote` or the readiness handlers, so they assert `editorSession` calls instead (`open` arguments, `reset('New Chart')`, `switchDifficulty`, `setSoundChips`). Delete cases that tested only the removed internals.
    - Update `DTXSwitcherModal.test.ts`. Add: two clicks whose first parse resolves last call `editorSession.open` once, with the second chart.
    - In `page.render.test.ts`, unmount while the `SimFile` preload is pending, then reject it: no toast, no `reset` and no `open`.
- [ ] Checks: `bun run --filter=dtx-web check`, `bun run --filter=dtx-web test` and `bun run lint`.

## Task 5: Desktop shell

- [ ] `services/desktopFileProvider.ts`: drop the intermediate `Blob` and build `new File([content], fileName, { type })` directly. Today `new File([blob], fileName)` leaves `file.type` empty, which would silently defeat the charset rule. `type` is `text/plain;charset=utf-8` when the content is a `string`; binary content keeps `getFileType(fileName)`. In `desktopFileProvider.test.ts`, assert `file.type` for a text read and for a binary read.
- [ ] `components/DesktopEditor.svelte`:
    - The first statement of `onMount`, synchronously and before `initializeEditor()` reaches `await pendingPhaserTeardown`, `await tick()`, `reset` or `loadChartFromPath`, is `const disconnect = editorSession.connect()`. The cleanup function calls `disconnect()` first, so an unmount during the first load drops that load.
    - Replace the blank store writes with `editorSession.reset(blank)`.
    - Keep the `mounted` checks. Add one after `listFiles`, one after the `SET.def` read and one at the top of the `catch`, so a shell that unmounted mid-load never calls `open` or sets `chartLoadError`.
    - `loadChartFromPath`: keep `desktopHost.listFiles`, the error strings and the priority order. Only when the listing has a `SET.def` entry (case-insensitive), read it with `getFileProvider().getFile(null, setDef.fileName)` and parse it with `new SimFile([file]).parseHeader(file)` inside a `try`. A missing entry, an `undefined` file or a parse error gives `simfile = null`. Keep the ordered `.dtx` levels in shell state for the picker, then call `await editorSession.open({ simfile, levels, localSamplePaths: true })`, where the levels are `{ id: name, label: name.replace(/\.dtx$/i, ''), fileName: name }`. Set `selectedDtx = first` before the call. A rejection sets `chartLoadError = \`Could not load ${name}: ${error}\``and`selectedDtx = $sessionState.current ?? ''`. The picker still lists the folder because that listing is shell state, and the cleared selection lets the user retry the same failed file after fixing the read.
    - `switchChartDifficulty(name)`: set `selectedDtx = name`, then `editorSession.switchDifficulty(name)` once a chart is committed (desktop ids are file names). With no committed chart, reopen the shell-owned chart with `initialLevelId: name`. On rejection, show the same error and set `selectedDtx` back to `$sessionState.current ?? ''`; a `NOTE_IMPORT_ERROR` listener does the same after the session rolls an import back. The value prop has to change for the DOM `<select>` to roll back; the empty fallback leaves nothing selected when no chart is committed, so that failed file remains retryable.
    - `EditorContextBar` gets `difficulties` from the shell-owned folder levels and `currentDtx={selectedDtx}`.
    - `isEditorReady = $sessionState.ready && !$sessionState.loading`.
    - Delete `pendingImport`, `readyEditor`, `editorAwaitingReload`, `importWhenReady`, `handleEditorLoaded`, `handleValidationError`'s editor restore (keep the message and timeout), `readSetDef`, `loadDifficulty`, `loadVersion`, `loadedDtx`, `dtxFiles`, `joinFolderPath`, the `ChartFile`/`ChartImport` types and the imports that become unused (`toBlobPart`, `DTXFile` if unused, `Editor` type).
- [ ] `DesktopEditor.test.ts`:
    - Assert `editorSession.reset`, `open` (level order, `localSamplePaths: true`, a `null` simfile when `SET.def` is unlisted or unreadable, and no provider read for an unlisted `SET.def`) and `switchDifficulty`. Replace the existing `SET.def` → `set.def` fallback expectations, because that fallback is deleted.
    - Assert the chart-load error paths.
    - Assert that `connect` is called before the first `await` resolves.
    - Stale mount: mount A with `listFiles` pending, unmount A, mount B and let it load, then resolve A's `listFiles`. Expect exactly one `open` (B's levels), no `reset` after A's unmount and no `chartLoadError`. Checking only that disconnect ran would miss this.
    - First read fails: `open` rejects, the error shows, the selector stays visible with every level and no selection, and after the read is fixed choosing the same failed file again reopens with that `initialLevelId` and commits it.
    - Keep the rollback assertion for a failed later switch (`DesktopEditor.test.ts:917-923`): the selector returns to `ext.dtx`.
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
    - Add `ext.dtx` to the song folder: `Buffer.concat([Buffer.from('#TITLE:' + fixtureSongTitle + '\n#ARTIST:Integration Test\n#BPM:120\n#DLEVEL:70\n#COMMENT:'), Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]), Buffer.from('\n')])`. The bytes are Shift-JIS for `テスト`. `#TITLE`, `#ARTIST` and `#BPM` match `basic.dtx`, so the Rust scan's first-file-wins `bpm`/`artist` do not depend on directory read order.
    - Update the three assertions in `specs/native-filesystem.e2e.ts` that the extra file changes:
        - the `listFiles` listing gains `ext.dtx`;
        - `parsed.levels`, sorted by `fileName`, equals `[{ label: 'BASIC', level: 50, fileName: 'basic.dtx' }, { label: 'EXT', level: 70, fileName: 'ext.dtx' }]`. `EXT` is `fallback_level_label` for a file not in `SET.def`, and sorting removes the dependence on read order;
        - `exportSongToZip` returns `filesCount: 4`.
          The `toMatchObject({ bpm: 120, artist: 'Integration Test' })` assertion stays as it is.
- [ ] `specs/workspace-library.e2e.ts` `opens a local song in the editor`, after the existing assertions:
    - Expect the difficulty `<select>` value to be `ext.dtx`, `#level-input` to be `70` and `#comment-input` to be `テスト`. This proves the Shift-JIS → native text → provider → `DTXFile` path.
    - Select `basic.dtx`. Expect `#level-input` to be `50` and no "Could not load" text.
    - Save `test-results/hpa-1042/desktop-editor.png` with `browser.saveScreenshot`.

## E2E acceptance (MCP-executed)

An agent runs every check through its tools, with no human step. Web is the main platform. Desktop also runs, because Task 5 changes desktop-only file reading (`DesktopFileProvider` charset, `SET.def`/DTX through the provider).

1. **Reference scan.** These return nothing:
    - `git grep -nwE "fetchRemote|getCachedMeasureOffset|generateDataHash|importWhenReady|editorAwaitingReload|loadLocalFile" -- packages`. Whole-word matching keeps `fetchRemoteChartFile` and `SongDetails.svelte`'s `loadLocalFiles` out.
    - `git grep -nw switchWorkspaceDTX -- 'packages/dtx-web/src/routes'`. The modal keeps its own handler with that name.
    - `git grep -nw onSwitchDTX -- packages/dtx-web/src`.

    The store scan `git grep -nE "store\.(currentDtxFile|currentSimfile|currentSoundChip|currentDifficulty|currentSimfileID|editorNotes|measureCount)\.set" -- 'packages/dtx-web/src' 'packages/dtx-desktop/src/renderer/src' ':!**/*.test.ts'` also returns nothing. It is the ticket's "neither shell writes the editor stores".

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
    - in the desktop shot, the context bar selector showing `BASIC` (the option label; its value is `basic.dtx`);
    - no clipped, overlapping or missing navigation, tabs or dock controls.

## Risks

- **`__mocks__/@dtx/common.ts` is a Turbo global input.** Changing it reruns every package's unit tests. That is expected; budget for it.
- **The first Play on web now waits for the chip downloads.** Before this change, the page load waited for them instead. The scene's existing `pendingPreviewStart` already holds playback until sounds are ready, and `Preview.test.ts` covers that. No E2E plays the editor preview; adding one is out of scope.
- **The desktop fixture's extra `ext.dtx` affects other specs.** It changes the folder listing, the Rust level scan and the ZIP export count; Task 6 updates all three assertions. Matching `#TITLE`/`#ARTIST`/`#BPM` keeps the library title and the first-file-wins metadata stable, and the full desktop suite runs in step 4.
- **`isDirty` now means only "unsaved edits".** Any caller that relied on `setDirty(true)` after an import to force a preview rebuild is now covered by `Editor.handleNoteImport` stopping `Preview`. The search before coding should confirm that no other caller relies on it.
