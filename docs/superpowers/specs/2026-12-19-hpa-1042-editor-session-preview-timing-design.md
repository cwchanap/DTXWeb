# HPA-1042: One editor session and one preview timing model

- Linear: [HPA-1042](https://linear.app/cwchanap/issue/HPA-1042/dtxwebarchitecture-one-editor-session-and-one-preview-timing-model)
- Baseline: main `be8f3614`. Both blockers are Done: HPA-1037 (timing on `buildChartTiming`) and HPA-1039 (shared packages from source).
- Plan: [2026-12-19-hpa-1042-editor-session-preview-timing.md](../plans/2026-12-19-hpa-1042-editor-session-preview-timing.md)

## Goal and scope

The web editor page and the desktop editor component both load a chart in the same steps. Each one parses the notes, BPM and chips, writes the shared editor stores, emits `NOTE_IMPORT` and switches difficulty. A fix in one editor does not reach the other. The web app also repeats the remote chip fetch in three places.

Part 2 of the ticket is mostly done already. Commit `a0e2b12d` moved the editor preview onto `buildChartTiming` through `PreviewCalculations`. Two things are left:

- `Preview.setChartData` still chooses between two timing inputs.
- `PreviewCalculations` keeps a hash and two caches on top of the timing.

No test proves that the editor preview and the web preview page agree.

**In scope**

1. `editorSession`: a plain TypeScript module in `@dtx/common`. It is the only code that writes the editor stores when a chart is loaded.
2. The web page, the web `DTXSwitcherModal` and `DesktopEditor` load, import, reset and switch difficulty only through the session.
3. Chips resolve only through `IFileProvider`. `WebFileProvider` fetches a missing remote file from the bucket, and `SoundTab` looks files up through the provider. The two prefetch loops on the web page, the remote branch in `SoundTab` and `SoundChip.fetchRemote` are deleted.
4. Desktop reads `SET.def` and the `.dtx` files through `DesktopFileProvider`. Listing the song folder stays on `desktopHost.listFiles`.
5. The editor preview builds its timing input in one way, through `buildTimingInput`. `PreviewCalculations` holds a single `ChartTiming`.
6. A parity test: the same chart gives the same measure start times and note times in the editor preview and on the preview page.

**Non-goals**

- No changes to the Phaser scenes or the Svelte stores, and no new state library (ticket decision).
- Playing preview audio through the shared preview audio engine, and dropping the XA→WAV re-encode, are out of scope (ticket decision).
- On the web, remote charts still preload through `SimFile.parseFromRemoteURL[WithMetadata]`. That code owns the R2 key resolution for SET.def references (`fetchRemoteChartFile`). Moving chart reads behind `WebFileProvider` is deferred.
- User edits in common components are not loading. The `MainTab` field writes and the `SoundTab` chip edits stay as they are.
- No hardening, shims or deprecations. `SoundChip.fetchRemote`, the `bucketUrl` prop on `SoundTab`/`EditorTabs` and the `onSwitchDTX` prop on `DTXSwitcherModal` are deleted. `SoundTab`'s `loadLocalFile` callback becomes `compact?: boolean`, the same name `MainTab` already uses for the desktop dock layout.
- No change to: workspace import and export, the sound library, file export and save targets, or the folder listing on desktop.

## Current code (verified on `be8f3614`)

| Where                                                | Today                                                                                                                                                                                                                                                                                                                                                                                                         | After                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web `editor/[[simfileID]]/+page.svelte` (711 lines)  | Writes the stores in `handleFileImport`, `createNewFile`, `switchToLevel`, the mount load, the mount failure path and `refreshSoundLibraryLinks`. Fetches remote chips into `FileManager` in two copied loops (`:337-360`, `:471-497`). Tracks readiness through `SCENE_READY`/`EDITOR_LOADED`/`NOTE_IMPORT`. Waits for `SCENE_READY`, then stops `Preview` and sets the editor dirty (`switchWorkspaceDTX`). | Calls `editorSession`. Readiness comes from `editorSession.state`. The prefetch loops, `switchWorkspaceDTX`, `getAvailableLevels`, the `FileManager` import and the three readiness handlers are deleted.                                                                                                                                                                                                                                                                                 |
| Web `DTXSwitcherModal.svelte:41-59`                  | Parses the DTX, writes five stores and emits `NOTE_IMPORT`.                                                                                                                                                                                                                                                                                                                                                   | `editorSession.open({ simfile, levels: [{ id: dtxPath, label, fileName: dtxPath, dtx }] })`                                                                                                                                                                                                                                                                                                                                                                                               |
| Web `DifficultyModal.svelte`                         | Options keyed by SET.def slot, subtitle `Level {slot}`                                                                                                                                                                                                                                                                                                                                                        | Unchanged. The page maps session levels back to slots (see Shells).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Desktop `DesktopEditor.svelte` (539 lines)           | Blank-chart store writes (`:230-243`); `readSetDef`, `loadChartFromPath` and `loadDifficulty` over `desktopHost.readFile`; the `pendingImport`/`readyEditor`/`editorAwaitingReload` handshake; `loadVersion` guard; `editor.setDirty(true)` after import                                                                                                                                                      | Lists the folder, picks the level order, builds levels and calls `editorSession`. The handshake, the version guard, `readSetDef`, `loadDifficulty` and `joinFolderPath` are deleted.                                                                                                                                                                                                                                                                                                      |
| `DesktopFileProvider.getFile`                        | Native text results are already decoded. They go into a typed `Blob`, then `new File([blob], fileName)`, which leaves `file.type` empty.                                                                                                                                                                                                                                                                      | Builds `new File([content], fileName, { type })` directly. Text results get `text/plain;charset=utf-8`; binary keeps `getFileType`.                                                                                                                                                                                                                                                                                                                                                       |
| `DTXFile.parseWithEncodingDetection`                 | Tries Shift-JIS first, without `fatal`. It would turn UTF-8 Japanese text into mojibake.                                                                                                                                                                                                                                                                                                                      | A `File` that declares `charset=utf-8` is read with `file.text()`, and `detectedEncoding` stays unset. This matches today's desktop `new DTXFile(text)`.                                                                                                                                                                                                                                                                                                                                  |
| `WebFileProvider`                                    | Reads `FileManager` only                                                                                                                                                                                                                                                                                                                                                                                      | When a file is not in `FileManager` and both a simfile id and a bucket URL are set, it fetches the sample from R2 the way `PreviewAudioEngine` already does (`previewAudioEngine.ts:186-199`): `normalizeAudioReference` (backslashes to `/`, rejects `..`/absolute paths), per-segment `encodeURIComponent` (so `snare#1.wav` is not cut off as a URL fragment), a bucket URL without trailing slashes, and `undefined` on a rejected or non-OK fetch. A hit is cached in `FileManager`. |
| `SoundTab.playAudio:84-135`                          | Three branches: remote `FileManager` + `fetchRemote`, the desktop `loadLocalFile` callback, and local `FileManager` + `simfile.files`                                                                                                                                                                                                                                                                         | `chip?.file ?? (await getFileProvider().getFile(simfileID ?? null, file)) ?? simfile?.files.find(...)`                                                                                                                                                                                                                                                                                                                                                                                    |
| `SoundChip.fetchRemote` (`dtx.ts:46-61`)             | Called only by the web page and `SoundTab`                                                                                                                                                                                                                                                                                                                                                                    | Delete it, with its tests.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Editor.handleNoteImport`                            | Restarts the editor, but a paused `Preview` keeps the old chart. Desktop works around this with `setDirty(true)`, the web workspace switch with `scene.stop(Preview)`, and web `switchToLevel` not at all (a bug).                                                                                                                                                                                            | Stops a running or paused `Preview` before it restarts. The two workarounds are deleted, and `isDirty` again means only "unsaved edits", which the web New File confirmation reads.                                                                                                                                                                                                                                                                                                       |
| `Preview` `currentSoundChip` subscriber (`:186-198`) | Reloads sounds on every chip write, even while the scene is paused. A difficulty switch writes the new chips while `Preview` is paused, so it starts downloading them just before `NOTE_IMPORT` stops the scene.                                                                                                                                                                                              | Returns early while `this.scene.isPaused()`. A chip edit made while paused already marks the editor dirty, and the next Play runs `updateData()` → `startPreview()`, which reloads sounds.                                                                                                                                                                                                                                                                                                |
| `Preview.setChartData:96-121`                        | Uses `buildTimingInput` only when lane 02 or 03 exists. Otherwise it uses the editor's lanes plus `BaseGame.parseMeasureLength`.                                                                                                                                                                                                                                                                              | Always uses `editorTimingInput(dtx ?? new DTXFile(), data)`. `this.measureLength` comes from that input.                                                                                                                                                                                                                                                                                                                                                                                  |
| `previewCalculations.ts`                             | `generateDataHash`, `validateCache`, `invalidate`, two `Map` caches, `getCachedMeasureOffset` and its own `BPM_NOTE_ID`, all on top of a lazily built `ChartTiming`                                                                                                                                                                                                                                           | Holds one `ChartTiming`, built in `update()`. Adds `editorTimingInput()`. Everything else listed is deleted.                                                                                                                                                                                                                                                                                                                                                                              |

## Design

### `editorSession` (`packages/common/src/lib/services/editorSession.ts`, exported from the `@dtx/common` root)

It imports only `svelte/store`, the shared `store`, `EventBus`/`EventType` (which do not use Phaser), `getFileProvider` and the chart types, so the root barrel stays free of Phaser and safe for SSR.

```ts
export interface ChartLevel {
	id: string; // unique per chart: the SET.def slot on web remote charts, the file name elsewhere
	label: string; // shown in pickers; written to currentDifficulty
	fileName: string; // path read through IFileProvider when dtx is absent (may repeat across slots)
	dtx?: DTXFile; // already parsed (web remote preload, file import, workspace)
}

export interface EditorChart {
	levels: ChartLevel[]; // non-empty; levels[0] opens first
	simfileId?: string | null; // IFileProvider key and currentSimfileID (null = local)
	simfile?: SimFile | null;
	localSamplePaths?: boolean; // desktop: chip names honour #PATH_WAV
}

export interface EditorSessionState {
	levels: ChartLevel[];
	current: string | null; // id of the open level
	loading: boolean;
	ready: boolean; // the Editor scene has drawn the current chart
}

export const editorSession: {
	state: Readable<EditorSessionState>;
	connect(): () => void; // call on shell mount; call the returned function on unmount
	open(chart: EditorChart): Promise<void>;
	switchDifficulty(id: string): Promise<void>;
	reset(dtx?: DTXFile, difficulty?: string | null): void;
	setSoundChips(chips: SoundChip[]): void; // the web "refresh sound library links" action
};
```

What it does:

- **Load a level.** If the level has no `dtx`, the session reads `getFileProvider().getFile(simfileId, fileName)`, then runs `new DTXFile(file, label)` and `parse()`, and stores the result in `level.dtx`. Switching back to that level does not read it again, which is how web levels behave today. If the provider returns `undefined`, the load rejects with `Could not read <fileName>`.
- **Apply a loaded level.** The session emits `STOP_PREVIEW`, sets `isPreviewing` to `false` and sets `dtx.bpm ||= 120`. It then writes `currentSimfileID` → `currentSimfile` → `currentDtxFile` → `currentDifficulty` → `currentSoundChip`. The id is written before the chips so `Preview` resolves them against the new id, as `DTXSwitcherModal` requires today. Chips come from `parseSoundChips({ localPaths: localSamplePaths })`. Finally the session queues `NOTE_IMPORT(notes, bpmNotes)`.
- **Import handshake** (moved from desktop `importWhenReady`). A queued import goes out only after the editor has emitted `EDITOR_LOADED`. Sending it sets `ready` to `false`. The next `EDITOR_LOADED` sets it back to `true`. A `VALIDATION_ERROR` while an import is in flight also sets it back to `true`, because the editor reports the error and does not restart. `connect()` registers both listeners. The function it returns removes them and clears the pending import and `ready`.
- **Stale loads.** `open`, `switchDifficulty`, `reset` and disconnecting each bump a sequence number. A load that finishes after the number changed is dropped.
- **Errors.** `open` and `switchDifficulty` reject. The stores and `state.current` keep the previous chart, and `loading` returns to `false`. Each shell shows its own message: a toast and a reset on the web, `chartLoadError` on desktop.
- **`reset`.** Writes a blank chart: `currentSimfileID`/`currentSimfile` `null`, the given `dtx` and difficulty, `editorNotes {}`, chips `[]`, `measureCount 10`, `isPreviewing false`. It sets `levels` to `[]` and queues `NOTE_IMPORT([], {}, 10)`.

### Shells after the change

- **Web, remote chart.** The page loads a `SimFile` as it does today, then calls `open({ simfileId, simfile, levels })`. The levels are `simfile.levels`, highest slot first, as `{ id: String(slot), label, fileName: dtx.getFileName() ?? String(slot), dtx }`. Keying by slot keeps two SET.def slots that point at the same file (`a.dtx` and `./a.dtx`) distinct, so the keyed `{#each}` in `DifficultyModal` cannot hit `each_key_duplicate`. If the load fails, the page shows the toast and calls `createNewFile()` once. It no longer clears the stores twice.
- **Web, difficulty modal.** `DifficultyModal` and its test stay as they are, including the `Level {slot}` subtitle. For a remote chart the page passes `levels.map(l => ({ level: Number(l.id), label: l.label, isActive: l.id === current }))` and switches with `switchDifficulty(String(level))`. For any other chart it passes `[]`, which matches today: a workspace `SimFile` has no levels.
- **Web, file import:** `open({ levels: [{ id: file.name, label: 'Imported', fileName: file.name, dtx }] })`.
- **Web, new file:** `reset(new DTXFile(), 'New Chart')`.
- **Web, workspace switch:** the call shown in the table above.
- **Web, refreshing sound library links:** mutates the chips as today, then calls `setSoundChips`.
- **Web readiness:** `isEditorReady = $state.ready && !$state.loading`.
- **Connect first.** Both shells call `const disconnect = editorSession.connect()` synchronously as the first statement of `onMount`, before any `await`, and call `disconnect()` on unmount. Otherwise an unmount during the first load would leave the singleton's sequence number unbumped, and the late `open()` would write the stores and queue a stale import. On web, the child `<Main>` mounts before the page's `onMount`, but the Editor only emits `EDITOR_LOADED` after Phaser preloads its assets, so connecting at the top of `onMount` still catches it.
- **Desktop.** After connecting it calls `reset(blank)` (the blank chart is built as today). It lists the folder with `desktopHost.listFiles`. When the listing contains a `SET.def` (any case), it reads that file through the provider and parses it with `new SimFile([file]).parseHeader(file)`. A missing or unreadable `SET.def` gives a `null` SimFile and does not block loading. It orders the `.dtx` files by the existing priority list and calls `open({ simfile, levels, localSamplePaths: true })`, with `id` and `fileName` set to the file name and `label` set to the file name without `.dtx`. The context bar reads `difficulties`/`currentDtx` from `editorSession.state`, and `switchChartDifficulty` calls `editorSession.switchDifficulty`. The Phaser lifecycle, sidebar, song name and error strings stay in the shell.

### Preview timing

```ts
// previewCalculations.ts
export const editorTimingInput = (
	dtx: DTXFile,
	data: {
		bpm: number;
		notes: Record<string, LaneMeasureNote[]>;
		bpmNotes: Record<string, number>;
		measureCount: number;
	}
): TimingInput => {
	// `flat` only sizes measureCount, which is passed explicitly; [] skips dtx.parseNotes().
	const input = buildTimingInput(dtx, [], data.notes, data.measureCount);
	return {
		...input,
		bpm: data.bpm || input.bpm,
		bpmValueMap: { ...input.bpmValueMap, ...data.bpmNotes }
	};
};
```

`PreviewCalculations` takes `{ cellHeight, cellsPerMeasure }` in its constructor and starts with an empty timing. `update(input)` sets `this.timing = buildChartTiming(input)`. `getTimeElapsed` calls `timing.positionToTime`. `getPositionOffset` and `getCellHeight` stay as they are. `Preview.getTotalMeasureOffset` returns `getPositionOffset(measure)` directly.

`positionToTime` costs one array lookup plus a pass over the tempo events in that measure. Calling it per note costs about as much as the cache it replaces.

### Trade-offs

- **The session is a singleton.** The stores, `EventBus` and `IFileProvider` are already module singletons, and the common components read them directly. A factory would add a second owner of the same global state.
- **Levels carry an optional `dtx`, not a loader callback.** One `??` covers both a preloaded chart (web) and a lazily read one (desktop), and every read still goes through `IFileProvider`.
- **Remote chips load lazily on both platforms.** Today the web page waits for every chip before it shows notes. After the change, notes show as soon as the DTX is parsed, and the first Play waits for sounds through `Preview`'s existing loader. The total time is the same, but the editor appears sooner.
- **The charset rule sits in `DTXFile`, not in a new `IFileProvider.getText`.** A `Blob` built from a string really is UTF-8, so honouring the declared charset is correct for any provider. It needs no new interface method and no Rust change.
- **Stopping `Preview` in `Editor.handleNoteImport`** fixes the stale paused preview once, in the shared function, and removes both shell workarounds. With the paused-scene guard on the chip subscriber, a difficulty switch no longer downloads the new chips into a preview that is about to be stopped.
- **`WebFileProvider` reuses the R2 sample rules from `PreviewAudioEngine`** (`normalizeAudioReference` plus per-segment encoding) instead of building URLs its own way, so the editor and the preview page fetch the same objects.
