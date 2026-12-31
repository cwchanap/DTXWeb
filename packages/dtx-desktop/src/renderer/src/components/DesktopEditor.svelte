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
	import { Preloader, EventBus, EventType } from '@dtx/common/game';
	import { DesktopEditorScene } from '../scenes/DesktopEditorScene';
	import { DesktopPreview } from '../scenes/DesktopPreview';
	import {
		DTXFile,
		SimFile,
		editorSession,
		getFileProvider,
		setFileProvider,
		store,
		type ChartLevel
	} from '@dtx/common';
	import { DesktopFileProvider } from '../services/desktopFileProvider';
	import { desktopHost } from '../services/desktopHost';
	import {
		setEditorLeaveGuard,
		markEditorInitiatedNavigation
	} from '../services/editorLeaveGuard';
	import { isWindowsPath } from '../utils/fileUtils';
	import { editorMappingStore } from '../stores/editorMappingStore';
	import { workspaceStore } from '../stores/workspaceStore';
	import { toastStore } from '../stores/toastStore';
	import { Modal } from '@dtx/common/components';

	// Top-level alias: $-subscription needs a plain identifier, not editorSession.state.
	const sessionState = editorSession.state;

	interface Props {
		simFileId?: string;
	}

	let { simFileId }: Props = $props();

	// Editor state
	let gameContainer: HTMLDivElement;
	let game: Phaser.Game | null = null;
	let fileProvider: DesktopFileProvider | null = null;
	let isGameInitialized = $state(false);
	const SIDEBAR_WIDTH_DEFAULT = 320;
	let windowWidth = $state(window.innerWidth);
	// Leave 34 px per lane and 40 px of margin on either side of the chart.
	const minChartWidth = 14 * 34 + 80;
	const overlayDock = $derived(windowWidth < minChartWidth + SIDEBAR_WIDTH_DEFAULT);
	let isSidebarCollapsed = $derived(overlayDock);
	let currentSongName = $state<string | null>(null);
	let selectedDtx = $state('');
	// The picker belongs to the shell: session levels are committed chart
	// state, so an unreadable preferred file must still leave the folder's
	// files retryable here.
	let folderLevels = $state.raw<ChartLevel[]>([]);
	let folderSimfile: SimFile | null = null;
	// Set in onMount, cleared in its cleanup; guards the shell's own awaits so
	// an unmounted shell never calls open or writes chartLoadError.
	let mounted = false;
	const isEditorReady = $derived($sessionState.ready && !$sessionState.loading);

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

	// The one unsaved-changes prompt for Back, a difficulty switch, the
	// window close and a hash-driven departure (history navigation). The
	// trigger decides where "leave" goes; Save re-checks the session
	// afterwards.
	type LeaveTrigger = 'back' | 'difficulty' | 'close' | 'hash';
	let pendingLeave = $state<LeaveTrigger | null>(null);
	let pendingDifficultyId = $state<string | null>(null);
	let pendingHash = $state<string | null>(null);
	// The chart open when the prompt was raised; Save leaves only if this one
	// is still open without newer edits.
	let promptChartId = $state<string | null>(null);
	let isPromptSaving = $state(false);
	let unlistenClose: (() => void) | null = null;

	const isSavePromptOpen = $derived(pendingLeave !== null);
	const savePromptTitle = $derived.by(() => {
		const level = folderLevels.find((candidate) => candidate.id === $sessionState.current);
		const label = (level?.id ?? '').replace(/\.dtx$/i, '').toUpperCase();
		return label ? `Save changes to ${label}?` : 'Save changes?';
	});

	// Cancel, Escape and the close button leave everything as it was; the
	// difficulty picker goes back to the chart still open — even when a
	// superseding trigger replaced the attempted difficulty.
	const closeSavePrompt = () => {
		if (isPromptSaving) return;
		pendingLeave = null;
		pendingDifficultyId = null;
		pendingHash = null;
		promptChartId = null;
		selectedDtx = $sessionState.current ?? '';
	};

	const leaveNow = async () => {
		if (isPromptSaving) return;
		const trigger = pendingLeave;
		const difficultyId = pendingDifficultyId;
		const hash = pendingHash;
		pendingLeave = null;
		pendingDifficultyId = null;
		pendingHash = null;
		promptChartId = null;
		if (trigger === 'back') {
			navigateBack();
		} else if (trigger === 'difficulty' && difficultyId) {
			await performSwitchDifficulty(difficultyId);
		} else if (trigger === 'hash' && hash !== null) {
			// The shell refused this navigation on our behalf; the departure is
			// ours now and must not be prompted again.
			markEditorInitiatedNavigation();
			window.location.hash = hash;
		} else if (trigger === 'close') {
			await desktopHost.destroyWindow();
		}
	};

	// Leaves immediately unless the open chart has unsaved edits; then the
	// shared prompt takes over and every trigger waits inside it. The second
	// argument is the difficulty id for 'difficulty' and the destination hash
	// for 'hash'.
	const requestLeave = (trigger: LeaveTrigger, destination?: string) => {
		if (!isPromptSaving && !$sessionState.hasUnsavedChanges) {
			if (trigger === 'back') {
				navigateBack();
			} else if (trigger === 'difficulty' && destination) {
				void performSwitchDifficulty(destination);
			} else if (trigger === 'hash' && destination !== undefined) {
				markEditorInitiatedNavigation();
				window.location.hash = destination;
			} else if (trigger === 'close') {
				void desktopHost.destroyWindow();
			}
			return;
		}
		pendingLeave = trigger;
		pendingDifficultyId = trigger === 'difficulty' ? (destination ?? null) : null;
		pendingHash = trigger === 'hash' ? (destination ?? null) : null;
		promptChartId = $sessionState.current;
	};

	// R18′: the newest save promise issued by any Save control (button,
	// Ctrl/Cmd+S, the prompt). A press during a save coalesces in the session
	// into one follow-up whose promise lands here, so the prompt's leave
	// decision can never precede the last requested write. The session's raw
	// promise is kept (not failure-converted) so the decision can also read
	// the newest attempt's rejection.
	let newestSave: Promise<void> | null = null;

	const handlePromptSave = async () => {
		if (!fileProvider || isPromptSaving || $sessionState.current === null) return;
		isPromptSaving = true;
		// Decision loop: await the newest save; when it settles, a newer one
		// may already have been issued (a Ctrl/Cmd+S during the wait coalesces
		// into one follow-up) — repeat until the awaited promise is still the
		// newest after settling. A promise that stays the newest exits the
		// loop, so it terminates.
		let newestFailed = false;
		try {
			let awaited = saveThroughTarget();
			for (;;) {
				newestFailed = await awaited.then(
					() => false,
					() => true
				);
				if (newestSave === awaited) break;
				const supersededBy = newestSave;
				if (supersededBy === null) break;
				awaited = supersededBy;
			}
		} finally {
			isPromptSaving = false;
		}
		// Leave only if the newest attempt resolved, that chart is still open
		// and has no newer edits; a rejected newest attempt keeps the prompt
		// open (its error is already shown by the save path).
		if (
			!newestFailed &&
			!$sessionState.hasUnsavedChanges &&
			$sessionState.current === promptChartId
		) {
			await leaveNow();
		}
	};

	const navigateBack = () => {
		markEditorInitiatedNavigation();
		window.location.hash = '';
	};

	const handleBackToWorkspace = () => {
		requestLeave('back');
	};

	// One save attempt through the platform target; a failure keeps the chart
	// unsaved and is reported once through the app's notification path. The
	// returned promise is the raw newest save (R18′): it keeps rejecting so
	// the prompt's leave decision reads the attempt's outcome — the catch
	// here only reports and marks the rejection handled. Repeated presses
	// share the queued promise, so only a new promise gets a new handler.
	const saveThroughTarget = (): Promise<void> => {
		if (!fileProvider) return Promise.resolve();
		const save = editorSession.save(fileProvider.saveTarget);
		if (save !== newestSave) {
			newestSave = save;
			save.catch((error) => {
				toastStore.error(
					`Could not save the chart: ${error instanceof Error ? error.message : String(error)}`
				);
			});
		}
		return save;
	};

	const BLUR_COMMIT_INPUT_TYPES = new Set([
		'text',
		'number',
		'search',
		'url',
		'tel',
		'email',
		'password'
	]);

	const isBlurCommitField = (
		element: Element
	): element is HTMLInputElement | HTMLTextAreaElement =>
		element instanceof HTMLTextAreaElement ||
		(element instanceof HTMLInputElement && BLUR_COMMIT_INPUT_TYPES.has(element.type));

	// Track the value and edit state of the focused text/number field so the
	// WebKit blur fallback only fires for an actual pending edit — never for
	// an unchanged field, a <select>, or a file/toggle input.
	let focusedFieldState: {
		element: HTMLInputElement | HTMLTextAreaElement;
		initialValue: string;
		edited: boolean;
	} | null = null;

	const handleFocusIn = (event: FocusEvent) => {
		const target = event.target;
		if (target instanceof HTMLElement && isBlurCommitField(target)) {
			focusedFieldState = {
				element: target,
				initialValue: target.value,
				edited: false
			};
		} else {
			focusedFieldState = null;
		}
	};

	const handleInput = (event: Event) => {
		const target = event.target;
		if (focusedFieldState && target === focusedFieldState.element) {
			focusedFieldState.edited = true;
		}
	};

	const handleChange = (event: Event) => {
		if (focusedFieldState && event.target === focusedFieldState.element) {
			focusedFieldState.initialValue = focusedFieldState.element.value;
			focusedFieldState.edited = false;
		}
	};

	// Panel fields commit on blur, so an edit still being typed is not in the
	// chart yet. WebKit can skip a number input's change event on this
	// programmatic blur path, so the boundary emits that commit itself only
	// when the browser did not and the focused text/number field changed since
	// it received focus. Focus returns so typing goes on instead of hitting
	// editor keys.
	const commitFocusedField = () => {
		const focused = document.activeElement;
		if (!(focused instanceof HTMLElement)) return;
		const snapshot = focusedFieldState;
		const hasPendingEdit =
			snapshot !== null &&
			snapshot.element === focused &&
			snapshot.edited &&
			snapshot.element.value !== snapshot.initialValue;
		let browserCommitted = false;
		const noteBrowserCommit = () => {
			browserCommitted = true;
		};
		focused.addEventListener('change', noteBrowserCommit, { once: true });
		focused.blur();
		focused.removeEventListener('change', noteBrowserCommit);
		if (!browserCommitted && hasPendingEdit) {
			focused.dispatchEvent(new Event('change', { bubbles: true }));
		}
		focused.focus({ preventScroll: true });
	};

	const handleSave = () => {
		if ($sessionState.current === null) return;
		commitFocusedField();
		void saveThroughTarget();
	};

	const handleEditorKeydown = (event: KeyboardEvent) => {
		if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
			event.preventDefault();
			// The prompt's own Save entry point while it is idle; a press during
			// its save still coalesces into a queued follow-up.
			if (isSavePromptOpen && !isPromptSaving) {
				void handlePromptSave();
			} else {
				void handleSave();
			}
		}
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

	// connect() registers the session rollback listener before this one, so
	// the picker reads the committed chart that rollback restored.
	const handleNoteImportError = () => {
		selectedDtx = $sessionState.current ?? '';
	};

	onMount(() => {
		// Connect before any await so an unmount during the first load still
		// bumps the session's sequence and drops the late open().
		const disconnect = editorSession.connect();
		mounted = true;
		// A hash-driven departure (history navigation among them) reaches the
		// shell, which consults this guard — a dirty chart refuses the
		// departure behind the shared prompt instead of being unmounted by it.
		setEditorLeaveGuard((targetHash: string) => {
			commitFocusedField();
			if (!isPromptSaving && !$sessionState.hasUnsavedChanges) return true;
			requestLeave('hash', targetHash);
			return false;
		});
		// The macOS Quit item closes the window, which reaches this request:
		// an unsaved chart holds the window open behind the shared prompt.
		desktopHost
			.onWindowCloseRequested(async () => {
				commitFocusedField();
				if (!isPromptSaving && !$sessionState.hasUnsavedChanges) return true;
				requestLeave('close');
				return false;
			})
			.then((unlisten) => {
				if (mounted) unlistenClose = unlisten;
				else unlisten();
			})
			.catch(() => {
				// Without the close seam (e.g. a non-Tauri host) the window just
				// closes as before; nothing here can recover that.
			});
		// Set up validation and import error event listeners
		EventBus.on(EventType.VALIDATION_ERROR, handleValidationError);
		EventBus.on(EventType.NOTE_IMPORT_ERROR, handleNoteImportError);

		// Resolve the song folder and reset the session synchronously — before
		// the Phaser teardown await below, which can pend for the whole 5 s
		// destroy timeout. A remount must not expose the previous chart's
		// picker or dock state (and its folder's files) during that window;
		// everything needed here is a synchronous read. The resolution stays
		// inside a try: connect() and the EventBus listener above are already
		// live and only the returned cleanup releases them, so a synchronous
		// throw (decodeURIComponent rejects a malformed '#editor/%' hash)
		// must not escape onMount.
		let folderPath: string | null | undefined;
		let id: string | null = null;
		try {
			const workspacePath = $workspaceStore.path;
			id = simFileId ? decodeURIComponent(simFileId) : null;
			const metadata = id ? editorMappingStore.getSongMetadata(id) : null;
			folderPath = id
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
		} catch (error) {
			console.error('Failed to resolve the editor folder:', error);
			chartLoadError = 'Could not initialize the desktop editor.';
		}

		// Local samples are relative to the song directory, including for linked songs.
		fileProvider = new DesktopFileProvider(folderPath);
		setFileProvider(fileProvider);
		const blank = new DTXFile();
		blank.title = currentSongName || id || 'New Song';
		blank.artist = 'Unknown Artist';
		blank.comment = '';
		blank.bpm = 120;
		blank.level = 1;
		editorSession.reset(blank);

		const initializeEditor = async () => {
			try {
				await pendingPhaserTeardown;
				await tick();
				if (!mounted) return;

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

					game = new Phaser.Game(gameConfig);
					isGameInitialized = true;
					if (import.meta.env.VITE_WDIO === 'true') {
						// Debug-only E2E seam: the webview DOM cannot show Phaser
						// state, so WDIO specs read the editor scene (loaded notes,
						// note selection) through the game instance. Nothing is set
						// outside WDIO builds.
						(window as unknown as { __dtxEditorGame?: Phaser.Game }).__dtxEditorGame =
							game;
					}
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
			disconnect();
			mounted = false;
			focusedFieldState = null;
			setEditorLeaveGuard(null);
			if (unlistenClose) {
				unlistenClose();
				unlistenClose = null;
			}
			if (import.meta.env.VITE_WDIO === 'true') {
				delete (window as unknown as { __dtxEditorGame?: Phaser.Game }).__dtxEditorGame;
			}
			store.isPreviewing.set(false);
			EventBus.off(EventType.VALIDATION_ERROR, handleValidationError);
			EventBus.off(EventType.NOTE_IMPORT_ERROR, handleNoteImportError);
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

	const loadChartFromPath = async (folderPath: string) => {
		try {
			folderLevels = [];
			folderSimfile = null;
			const { files, error } = await desktopHost.listFiles<{
				files: Array<{ fileName: string }>;
				error?: string;
			}>(folderPath);
			if (!mounted) return;
			if (error) {
				chartLoadError = `Could not load chart files: ${error}`;
				return;
			}

			// Order the .dtx files by the existing priority list; unlisted
			// names keep their listing order behind the known difficulties.
			const priority = ['real.dtx', 'mas.dtx', 'ext.dtx', 'adv.dtx', 'bas.dtx', 'nov.dtx'];
			const rank = (fileName: string) => {
				const index = priority.indexOf(fileName.toLowerCase());
				return index === -1 ? priority.length : index;
			};
			const names = files
				.map(({ fileName }) => fileName)
				.filter((fileName) => /\.dtx$/i.test(fileName))
				.sort((a, b) => rank(a) - rank(b));

			// SET.def is read only when the listing names it (any case); a
			// missing, unreadable or unparseable one leaves simfile null and
			// never blocks loading the DTX files.
			let simfile: SimFile | null = null;
			const setDef = files.find(({ fileName }) => fileName.toLowerCase() === 'set.def');

			// Only the names this load reads through the provider resolve
			// literally — the chart levels and SET.def come from the native
			// listing, so a POSIX '\' in them is a filename character.
			// Authored #WAV/#PATH_WAV sample paths are never registered:
			// `sound\kick.wav` keeps separator semantics and resolves to
			// `sound/kick.wav` even when the root literally contains a
			// `sound\kick.wav` file.
			fileProvider?.setListedFileNames(setDef ? [...names, setDef.fileName] : names);

			if (setDef) {
				try {
					const file = await getFileProvider().getFile(null, setDef.fileName);
					if (file) {
						const parsed = new SimFile([file]);
						await parsed.parseHeader(file);
						simfile = parsed;
					}
				} catch (error) {
					console.warn('Error reading SET.def file:', error);
				}
			}
			if (!mounted) return;

			if (!names.length) {
				if (simFileId) chartLoadError = 'No DTX files found in the song folder.';
				return;
			}

			folderLevels = names.map((name) => ({
				id: name,
				label: name.replace(/\.dtx$/i, ''),
				fileName: name
			}));
			folderSimfile = simfile;
			// The session opens levels[0] first, which is the priority pick.
			selectedDtx = names[0];
			chartLoadError = null;
			try {
				await editorSession.open({
					simfile,
					levels: folderLevels,
					localSamplePaths: true
				});
			} catch (error) {
				chartLoadError = `Could not load ${names[0]}: ${error}`;
				// Nothing committed on an initial failure: leave no option selected
				// so the failed file itself can be chosen again after the read is fixed.
				selectedDtx = $sessionState.current ?? '';
			}
		} catch (error) {
			if (!mounted) return;
			console.error('Error loading chart from path:', error);
			chartLoadError = `Could not load chart files: ${error}`;
		}
	};

	// The prompt's leave path for a difficulty switch runs the same flow as
	// the picker itself; a failed switch still rolls the picker back. The DOM
	// select already shows the pick, so the prop follows it and the cancel
	// path restores the open chart with a visible value change.
	const switchChartDifficulty = (name: string) => {
		selectedDtx = name;
		requestLeave('difficulty', name);
	};

	const performSwitchDifficulty = async (name: string) => {
		selectedDtx = name;
		chartLoadError = null;
		try {
			if (!$sessionState.current && folderLevels.some((level) => level.id === name)) {
				await editorSession.open({
					simfile: folderSimfile,
					levels: folderLevels,
					localSamplePaths: true,
					initialLevelId: name
				});
			} else {
				await editorSession.switchDifficulty(name);
			}
		} catch (error) {
			chartLoadError = `Could not load ${name}: ${error}`;
			// Roll the picker back to the chart the session still has open;
			// with no committed chart, leave nothing selected so the failed
			// file itself can be chosen again after the read is fixed.
			selectedDtx = $sessionState.current ?? '';
		}
	};
</script>

<svelte:window
	bind:innerWidth={windowWidth}
	onkeydown={handleEditorKeydown}
	onfocusin={handleFocusIn}
	oninput={handleInput}
	onchange={handleChange}
/>

<div class="bg-base text-base-text flex h-screen flex-col">
	<EditorContextBar
		songName={currentSongName}
		{simFileId}
		difficulties={folderLevels.map((level) => ({ name: level.id }))}
		currentDtx={selectedDtx}
		onBack={handleBackToWorkspace}
		onSwitchDifficulty={switchChartDifficulty}
		hasUnsavedChanges={$sessionState.hasUnsavedChanges}
		canSave={$sessionState.current !== null}
		onSave={() => void handleSave()}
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

	<Modal
		open={isSavePromptOpen}
		title={savePromptTitle}
		theme="dark"
		testId="save-prompt"
		dismissible={!isPromptSaving}
		onClose={closeSavePrompt}
	>
		{#if $sessionState.current === null}
			<p class="text-[13px] text-[#c9c5de]">
				There is no .dtx file open, so these changes cannot be saved.
			</p>
		{/if}
		{#snippet footer()}
			<!-- Mockup: ghost "Don't save" left; "Cancel" and pink "Save" right. -->
			<button
				type="button"
				data-testid="save-prompt-dont-save"
				class="mr-auto h-8 px-2 text-[13px] font-medium text-[#c9c5de] hover:text-[#f4f2fb] disabled:opacity-50"
				onclick={() => void leaveNow()}
				disabled={isPromptSaving}
			>
				Don't save
			</button>
			<button
				type="button"
				data-testid="save-prompt-cancel"
				class="h-8 rounded-[5px] border border-[#413957] bg-[#221e3a] px-[11px] text-[13px] font-medium text-[#f4f2fb] hover:bg-[#2a2540] disabled:opacity-50"
				onclick={closeSavePrompt}
				disabled={isPromptSaving}
			>
				Cancel
			</button>
			{#if $sessionState.current !== null}
				<button
					type="button"
					data-testid="save-prompt-save"
					class="h-8 rounded-md bg-[#ff2d9b] px-3.5 text-[13px] font-semibold text-[#190b19] hover:brightness-110 disabled:opacity-50"
					onclick={() => void handlePromptSave()}
					disabled={isPromptSaving}
				>
					Save
				</button>
			{/if}
		{/snippet}
	</Modal>
</div>
