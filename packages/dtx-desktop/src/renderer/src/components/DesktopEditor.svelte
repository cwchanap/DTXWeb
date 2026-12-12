<script module lang="ts">
	let pendingPhaserTeardown: Promise<void> = Promise.resolve();

	// Test-only hook: resets the module-scoped teardown promise so test suites
	// are not order-coupled by leftover chain state. Guarded by DEV so the
	// body is a no-op in production. The export itself is only imported by
	// DesktopEditor.test.ts; in production builds tree-shaking drops it since
	// no production code references it. Co-located with the state it resets
	// rather than split into a separate module to keep the teardown chain
	// logic in one place.
	export const __resetPendingTeardownForTests = (): void => {
		if (import.meta.env.DEV) {
			pendingPhaserTeardown = Promise.resolve();
		}
	};
</script>

<script lang="ts">
	// Desktop Editor component that uses common package components directly
	import { onMount, tick } from 'svelte';
	import Phaser from 'phaser';
	import { ChevronLeft, ChevronRight } from '@lucide/svelte';
	import EditorContextBar from './editor/EditorContextBar.svelte';
	import EditorDock from './editor/EditorDock.svelte';
	import TransportBar from './editor/TransportBar.svelte';
	import { type Editor, Preloader, EventBus, EventType } from '@dtx/common/game';
	import { DesktopEditorScene } from '../scenes/DesktopEditorScene';
	import { DesktopPreview } from '../scenes/DesktopPreview';
	import { DTXFile, type LaneMeasureNote, SimFile, setFileProvider, store } from '@dtx/common';
	import { DesktopFileProvider } from '../services/desktopFileProvider';
	import { desktopHost } from '../services/desktopHost';
	import { isWindowsPath, toBlobPart } from '../utils/fileUtils';
	import { editorMappingStore } from '../stores/editorMappingStore';
	import { workspaceStore } from '../stores/workspaceStore';

	interface ChartFile {
		name: string;
		path: string;
	}

	interface ChartImport {
		notes: LaneMeasureNote[];
		bpmNotes: Record<string, number>;
	}

	interface Props {
		simFileId?: string;
	}

	let { simFileId }: Props = $props();

	// Editor state
	let gameContainer: HTMLDivElement;
	let game: Phaser.Game | null = null;
	let isGameInitialized = $state(false);
	const SIDEBAR_WIDTH_DEFAULT = 320;
	let windowWidth = $state(window.innerWidth);
	// Leave 34 px per lane and 40 px of margin on either side of the chart.
	const minChartWidth = 14 * 34 + 80;
	const overlayDock = $derived(windowWidth < minChartWidth + SIDEBAR_WIDTH_DEFAULT);
	let isSidebarCollapsed = $derived(overlayDock);
	let currentSongName = $state<string | null>(null);
	let dtxFiles = $state<ChartFile[]>([]);
	let selectedDtx = $state('');
	let loadedDtx = '';
	let loadVersion = 0;
	let loadingChart = $state(false);
	let readyEditor = $state.raw<Editor | null>(null);
	let pendingImport: ChartImport | null = null;
	// Editor instance parked while its NOTE_IMPORT restart is in flight; restored
	// if the import fails validation (Editor reports instead of restarting).
	let editorAwaitingReload: Editor | null = null;
	const isEditorReady = $derived(readyEditor !== null && !loadingChart);

	const SIDEBAR_WIDTH_STORAGE_KEY = 'desktop_editor_sidebar_width';
	const storedSidebarWidth = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
	let sidebarWidth = $state(Number(storedSidebarWidth) || SIDEBAR_WIDTH_DEFAULT);
	let isDragging = $state(false);
	let minSidebarWidth = 120;
	let maxSidebarWidth = 600;
	let collapseThreshold = 50; // Width below which sidebar collapses
	const keyboardResizeStep = 20;
	let validationError = $state<string | null>(null); // Track validation errors
	let chartLoadError = $state<string | null>(null); // Track chart-folder load errors
	let validationErrorTimeout: ReturnType<typeof setTimeout> | null = null;

	// Persist sidebar width to localStorage so it survives remounts/reloads.
	// Skip writing during drag (handleMouseMove fires every pointermove) to
	// avoid a synchronous localStorage write per frame; the final width is
	// persisted when isDragging flips back to false on mouseup. The
	// last-persisted guard is seeded from the same localStorage read that
	// initializes sidebarWidth, so a mount with an unchanged value writes
	// nothing; a missing or invalid stored value persists the resolved default.
	let lastPersistedSidebarWidth: string | null = storedSidebarWidth;
	$effect(() => {
		if (isDragging) return;
		const serialized = String(sidebarWidth);
		if (serialized === lastPersistedSidebarWidth) return;
		try {
			localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, serialized);
			lastPersistedSidebarWidth = serialized;
		} catch {
			// localStorage can throw (quota exceeded, disabled in private mode);
			// sidebar width persistence is non-critical, ignore.
		}
	});

	const handleBackToWorkspace = () => {
		// Navigate back to workspace
		window.location.hash = '';
	};

	const handleMouseDown = (e: MouseEvent) => {
		e.preventDefault();
		isDragging = true;
		document.addEventListener('mousemove', handleMouseMove);
		document.addEventListener('mouseup', handleMouseUp);
		document.body.style.cursor = 'col-resize';
		document.body.style.userSelect = 'none';
	};

	const clampSidebarWidth = (width: number) =>
		Math.min(Math.max(width, minSidebarWidth), maxSidebarWidth);

	const applySidebarWidth = (newWidth: number) => {
		// Only collapse/expand, don't resize when collapsed
		if (isSidebarCollapsed) {
			if (newWidth > collapseThreshold) {
				isSidebarCollapsed = false;
				sidebarWidth = clampSidebarWidth(newWidth);
			}
			return;
		}

		if (newWidth < collapseThreshold) {
			isSidebarCollapsed = true;
			return;
		}

		sidebarWidth = clampSidebarWidth(newWidth);
	};

	const handleMouseMove = (e: MouseEvent) => {
		if (!isDragging) return;
		applySidebarWidth(e.clientX);
	};

	const handleMouseUp = () => {
		isDragging = false;
		document.removeEventListener('mousemove', handleMouseMove);
		document.removeEventListener('mouseup', handleMouseUp);
		document.body.style.cursor = '';
		document.body.style.userSelect = '';

		// Ensure minimum width when drag ends (but don't collapse)
		if (!isSidebarCollapsed && sidebarWidth < minSidebarWidth) {
			sidebarWidth = minSidebarWidth;
		}
	};

	const handleKeyResize = (e: KeyboardEvent) => {
		if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
			e.preventDefault();
			const delta = e.key === 'ArrowLeft' ? -keyboardResizeStep : keyboardResizeStep;
			const targetWidth = (isSidebarCollapsed ? minSidebarWidth : sidebarWidth) + delta;
			applySidebarWidth(targetWidth);
		} else if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			if (isSidebarCollapsed) {
				isSidebarCollapsed = false;
				sidebarWidth = clampSidebarWidth(sidebarWidth || minSidebarWidth);
			} else {
				isSidebarCollapsed = true;
			}
		}
	};

	const expandSidebar = () => {
		isSidebarCollapsed = false;
	};

	// Validation error handler
	const handleValidationError = (message: string) => {
		// A failed NOTE_IMPORT never restarts the Editor, so EDITOR_LOADED never
		// fires; restore the parked editor or Play/Zoom stay disabled forever.
		if (editorAwaitingReload) {
			readyEditor = editorAwaitingReload;
			editorAwaitingReload = null;
		}
		validationError = message;
		// Auto-hide error after 5 seconds
		if (validationErrorTimeout !== null) {
			clearTimeout(validationErrorTimeout);
		}
		validationErrorTimeout = setTimeout(() => {
			validationError = null;
			validationErrorTimeout = null;
		}, 5000);
	};

	onMount(() => {
		let mounted = true;
		// Set up validation error event listener
		EventBus.on(EventType.VALIDATION_ERROR, handleValidationError);

		const initializeEditor = async () => {
			try {
				await pendingPhaserTeardown;
				await tick();
				if (!mounted) return;

				const workspacePath = $workspaceStore.path;
				const id = simFileId ? decodeURIComponent(simFileId) : null;
				const metadata = id ? editorMappingStore.getSongMetadata(id) : null;
				const folderPath = id
					? metadata?.folderPath || editorMappingStore.getFolderPath(id)
					: workspacePath;
				if (id && folderPath) {
					currentSongName =
						metadata?.songName ||
						folderPath
							.split(isWindowsPath(folderPath) ? /[/\\]/ : /\//)
							.filter(Boolean)
							.pop() ||
						id;
				}

				// Local samples are relative to the song directory, including for linked songs.
				setFileProvider(new DesktopFileProvider(folderPath));
				const blank = new DTXFile();
				blank.title = currentSongName || id || 'New Song';
				blank.artist = 'Unknown Artist';
				blank.comment = '';
				blank.bpm = 120;
				blank.level = 1;
				store.currentSimfileID.set(null);
				store.currentSimfile.set(null);
				store.currentDifficulty.set(null);
				store.currentDtxFile.set(blank);
				store.editorNotes.set({});
				store.currentSoundChip.set([]);
				store.measureCount.set(10);
				store.isPreviewing.set(false);

				if (folderPath && folderPath !== '""') {
					await loadChartFromPath(folderPath);
				} else if (id) {
					chartLoadError = `Could not locate the song folder for ${id}.`;
				}

				// Initialize the Phaser game for the editor
				if (!mounted) return;
				if (gameContainer) {
					// Set up the game configuration for desktop; Preloader starts the Editor directly
					const gameConfig = {
						type: Phaser.AUTO,
						width: gameContainer.clientWidth,
						height: gameContainer.clientHeight,
						parent: gameContainer,
						scene: [Preloader, DesktopEditorScene, DesktopPreview],
						backgroundColor: '#151529',
						physics: {
							default: 'arcade',
							arcade: {
								gravity: { y: 0, x: 0 },
								debug: false
							}
						}
					};

					// Phaser's game-ready event precedes the Editor's NOTE_IMPORT listener.
					EventBus.on(EventType.EDITOR_LOADED, handleEditorLoaded);
					game = new Phaser.Game(gameConfig);
					isGameInitialized = true;
				} else {
					throw new Error('Desktop editor game container was not available');
				}
			} catch (error) {
				console.error('Failed to initialize desktop editor:', error);
				// Set initialized to true even on error so we don't show loading forever
				if (mounted) {
					chartLoadError = 'Could not initialize the desktop editor.';
					isGameInitialized = true;
				}
			}
		};

		// Start initialization
		initializeEditor();

		// Return cleanup function
		return () => {
			mounted = false;
			loadVersion++;
			EventBus.off(EventType.EDITOR_LOADED, handleEditorLoaded);
			store.isPreviewing.set(false);
			EventBus.off(EventType.VALIDATION_ERROR, handleValidationError);
			if (validationErrorTimeout !== null) {
				clearTimeout(validationErrorTimeout);
				validationErrorTimeout = null;
			}
			if (game) {
				const gameToDestroy = game;
				game = null;
				// Register the destroy listener before calling destroy so we
				// never miss the event, then resolve pendingPhaserTeardown only
				// when Phaser signals full teardown completion. Race with a
				// timeout so a missing 'destroy' event (scene throw during
				// shutdown, WebGL context loss) cannot hang every later mount.
				const teardownPromise = new Promise<void>((resolve) => {
					const timeout = setTimeout(() => {
						console.warn(
							'[DesktopEditor] Phaser destroy event did not fire within 5s; ' +
								'resolving teardown to avoid hanging subsequent mounts.'
						);
						resolve();
					}, 5000);
					gameToDestroy.events.once('destroy', () => {
						clearTimeout(timeout);
						resolve();
					});
					// If destroy throws synchronously (e.g. scene error during
					// shutdown), resolve like the missing-'destroy' event path so
					// pendingPhaserTeardown never rejects and hangs later mounts.
					try {
						gameToDestroy.destroy(true);
					} catch (err) {
						console.error('[DesktopEditor] Phaser destroy threw synchronously:', err);
						clearTimeout(timeout);
						resolve();
					}
				});
				pendingPhaserTeardown = pendingPhaserTeardown.then(
					() => teardownPromise,
					() => teardownPromise
				);
			}
		};
	});

	const joinFolderPath = (folderPath: string, fileName: string): string => {
		// Only real Windows path syntax (drive/UNC) selects '\' — a literal
		// backslash inside a POSIX folder name must be preserved.
		const windows = isWindowsPath(folderPath);
		const separator = windows ? '\\' : '/';
		const trimmed = folderPath.replace(windows ? /[/\\]+$/ : /\/+$/, '');
		return `${trimmed}${separator}${fileName}`;
	};

	// NOTE_IMPORT restarts the Editor and temporarily removes its listeners. Consume
	// the pending chart once and wait for the redraw before enabling playback.
	const importWhenReady = () => {
		if (!readyEditor || !pendingImport) return;
		const editor = readyEditor;
		const { notes, bpmNotes } = pendingImport;
		pendingImport = null;
		editorAwaitingReload = editor;
		readyEditor = null;
		EventBus.emit(EventType.NOTE_IMPORT, notes, bpmNotes);
		// A paused Preview still has the previous difficulty's lanes and timing.
		editor.setDirty(true);
	};

	const handleEditorLoaded = (editor: Editor) => {
		editorAwaitingReload = null;
		readyEditor = editor;
		importWhenReady();
	};

	const readSetDef = async (folderPath: string, name: string): Promise<SimFile | null> => {
		try {
			const result = await desktopHost.readFile(joinFolderPath(folderPath, name));
			if (result.error && name === 'SET.def') return readSetDef(folderPath, 'set.def');
			if (result.error) return null;
			const file = new File([toBlobPart(result.content)], name, { type: 'text/plain' });
			const simfile = new SimFile([file]);
			await simfile.parseHeader(file);
			return simfile;
		} catch (error) {
			// A missing or malformed SET.def must not block a playable DTX.
			console.warn('Error reading SET.def file:', error);
			return null;
		}
	};

	const loadChartFromPath = async (folderPath: string) => {
		const version = ++loadVersion;
		try {
			const { files, error } = await desktopHost.listFiles<{
				files: Array<{ fileName: string }>;
				error?: string;
			}>(folderPath);
			if (version !== loadVersion) return;
			if (error) {
				chartLoadError = `Could not load chart files: ${error}`;
				return;
			}

			const setDef = files.find(({ fileName }) => fileName.toLowerCase() === 'set.def');
			const simfile = await readSetDef(folderPath, setDef?.fileName ?? 'SET.def');
			if (version !== loadVersion) return;
			store.currentSimfile.set(simfile);

			dtxFiles = files
				.filter(({ fileName }) => /\.dtx$/i.test(fileName))
				.map(({ fileName }) => ({
					name: fileName,
					path: joinFolderPath(folderPath, fileName)
				}));
			if (!dtxFiles.length) {
				if (simFileId) chartLoadError = 'No DTX files found in the song folder.';
				return;
			}

			// Compare case-insensitively, but keep the exact filename for both IPC and the selector.
			const priority = ['real.dtx', 'mas.dtx', 'ext.dtx', 'adv.dtx', 'bas.dtx', 'nov.dtx'];
			const first =
				priority
					.map((name) => dtxFiles.find((file) => file.name.toLowerCase() === name))
					.find((file) => file !== undefined) ?? dtxFiles[0];
			await loadDifficulty(first);
		} catch (error) {
			if (version !== loadVersion) return;
			console.error('Error loading chart from path:', error);
			chartLoadError = `Could not load chart files: ${error}`;
		}
	};

	const loadDifficulty = async (file: ChartFile) => {
		const version = ++loadVersion;
		loadingChart = true;
		selectedDtx = file.name;
		chartLoadError = null;
		try {
			const result = await desktopHost.readFile(file.path);
			if (version !== loadVersion) return;
			if (result.error) throw new Error(result.error);

			// Native text results are already decoded, including Shift-JIS charts.
			const text =
				typeof result.content === 'string'
					? result.content
					: new TextDecoder().decode(result.content);
			const dtx = new DTXFile(text);
			await dtx.parse();
			if (version !== loadVersion) return;
			dtx.bpm ||= 120;
			const chips = dtx.parseSoundChips({ localPaths: true });
			pendingImport = { notes: dtx.parseNotes(), bpmNotes: dtx.parseBPMChanges() };
			loadedDtx = file.name;
			store.currentDifficulty.set(file.name.replace(/\.dtx$/i, ''));
			store.currentDtxFile.set(dtx);
			store.currentSoundChip.set(chips);
			importWhenReady();
		} catch (error) {
			if (version !== loadVersion) return;
			selectedDtx = loadedDtx;
			chartLoadError = `Could not load ${file.name}: ${error}`;
		} finally {
			if (version === loadVersion) loadingChart = false;
		}
	};

	const switchChartDifficulty = async (name: string) => {
		const file = dtxFiles.find((file) => file.name === name);
		if (!file) return;
		EventBus.emit(EventType.STOP_PREVIEW);
		store.isPreviewing.set(false);
		await loadDifficulty(file);
	};
</script>

<svelte:window bind:innerWidth={windowWidth} />

<div class="bg-base text-base-text flex h-screen flex-col">
	<EditorContextBar
		songName={currentSongName}
		{simFileId}
		difficulties={dtxFiles}
		currentDtx={selectedDtx}
		onBack={handleBackToWorkspace}
		onSwitchDifficulty={switchChartDifficulty}
	/>
	<div class="relative flex min-h-0 flex-1">
		<div
			class="border-hairline shrink-0 border-r {overlayDock
				? 'absolute inset-y-0 left-0 z-10 shadow-xl'
				: 'relative'}"
			style="width:{sidebarWidth}px;max-width:{maxSidebarWidth}px"
			hidden={isSidebarCollapsed}
		>
			<EditorDock simfileId={null} {chartLoadError} {validationError} {isEditorReady} />
			{#if overlayDock}
				<button
					class="bg-surface-3 text-hi absolute top-1/2 left-full flex h-14 w-7 -translate-y-1/2 items-center justify-center rounded-r-md"
					title="Collapse dock"
					onclick={() => (isSidebarCollapsed = true)}
				>
					<ChevronLeft size={17} />
				</button>
			{/if}
			<button
				type="button"
				class="hover:bg-cyan/40 absolute top-0 right-0 h-full w-1 cursor-col-resize"
				class:bg-cyan={isDragging}
				onmousedown={handleMouseDown}
				onkeydown={handleKeyResize}
				aria-label="Resize sidebar"
			></button>
		</div>
		{#if isSidebarCollapsed || overlayDock}
			<button
				class="border-hairline bg-surface-1 hover:text-cyan flex w-7 shrink-0 items-center justify-center border-r"
				onclick={expandSidebar}
				onmousedown={handleMouseDown}
				title="Expand dock"
				disabled={!isSidebarCollapsed}
			>
				<ChevronRight size={17} />
			</button>
		{/if}
		<div class="bg-base min-w-0 flex-1 overflow-auto">
			<div
				id="game-container"
				bind:this={gameContainer}
				class="h-full w-full"
				style:min-width="{minChartWidth}px"
			>
				{#if !isGameInitialized}
					<div class="text-dim flex h-full items-center justify-center">
						Initializing editor…
					</div>
				{/if}
			</div>
		</div>
	</div>
	<TransportBar {isEditorReady} />
</div>
