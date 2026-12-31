import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/svelte';

vi.mock('@lucide/svelte');

const mockEventBus = vi.hoisted(() => {
	const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
	return {
		on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event)!.push(cb);
		}),
		off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
			const arr = handlers.get(event);
			if (arr) {
				const idx = arr.indexOf(cb);
				if (idx >= 0) arr.splice(idx, 1);
			}
		}),
		emit: vi.fn((event: string, ...args: unknown[]) => {
			const arr = handlers.get(event);
			if (arr) arr.forEach((cb) => cb(...args));
		}),
		_reset: () => handlers.clear()
	};
});

vi.mock('@dtx/common/game', () => ({
	EventBus: mockEventBus,
	EventType: {
		EDITOR_LOADED: 'editor-loaded',
		VALIDATION_ERROR: 'validation-error',
		NOTE_IMPORT: 'note-import',
		NOTE_IMPORT_ERROR: 'note-import-error',
		STOP_PREVIEW: 'stop-preview',
		START_PREVIEW: 'start-preview',
		CELL_HEIGHT_UPDATE: 'cell-height-update'
	},
	Editor: class {
		static key = 'Editor';
	},
	Preloader: { key: 'Preloader' }
}));

vi.mock('@dtx/common/components', async (importOriginal) => ({
	...(await importOriginal<typeof import('@dtx/common/components')>()),
	MainTab: vi.fn(),
	SoundTab: vi.fn(),
	PreviewTab: vi.fn()
}));

const mockPhaserGame = vi.hoisted(() => {
	let destroyCallback: (() => void) | null = null;
	return {
		events: {
			once: vi.fn((event: string, cb: () => void) => {
				if (event === 'ready') {
					setTimeout(cb, 0);
				} else if (event === 'destroy') {
					destroyCallback = cb;
				}
			})
		},
		destroy: vi.fn(),
		scene: {
			getScene: vi.fn(() => null)
		},
		_takeDestroyCallback: () => {
			const cb = destroyCallback;
			destroyCallback = null;
			return cb;
		}
	};
});

const mockPhaserState = vi.hoisted(() => ({
	isDestroying: false,
	successfulGames: 0
}));

vi.mock('phaser', () => ({
	default: {
		Game: vi.fn(function () {
			if (mockPhaserState.isDestroying) {
				throw new Error('Previous Phaser game is still destroying');
			}
			mockPhaserState.successfulGames += 1;
			return mockPhaserGame;
		}),
		AUTO: 0
	},
	Game: vi.fn(function () {
		if (mockPhaserState.isDestroying) {
			throw new Error('Previous Phaser game is still destroying');
		}
		mockPhaserState.successfulGames += 1;
		return mockPhaserGame;
	}),
	AUTO: 0
}));

vi.mock('../scenes/DesktopPreview', () => ({
	DesktopPreview: { key: 'Preview' }
}));

const mockDesktopHost = vi.hoisted(() => ({
	readFile: vi.fn(),
	listFiles: vi.fn(),
	writeFile: vi.fn(),
	pathExists: vi.fn(),
	onWindowCloseRequested: vi.fn(),
	destroyWindow: vi.fn(),
	getWorkspaceRoot: vi.fn(),
	getCurrentWorkspaceRootId: vi.fn()
}));

vi.mock('../services/desktopHost', () => ({
	desktopHost: mockDesktopHost
}));

const mockAuthService = vi.hoisted(() => ({ restoreSession: vi.fn() }));

vi.mock('../services/authService', () => ({ authService: mockAuthService }));

const mockWorkspaceService = vi.hoisted(() => ({
	loadSubWorkspaces: vi.fn(),
	loadTreeStructure: vi.fn(),
	refreshDriveLinks: vi.fn(),
	getTransitionGeneration: vi.fn(() => 0),
	isTransitionCurrent: vi.fn(() => true),
	disposeOperations: vi.fn()
}));

vi.mock('../services/workspaceService', () => ({ workspaceService: mockWorkspaceService }));

const mockSimFileService = vi.hoisted(() => ({
	fetchUserSimFiles: vi.fn(),
	clearCache: vi.fn(),
	hasPendingFetch: vi.fn(() => false)
}));

vi.mock('../services/simFileService', () => ({ simFileService: mockSimFileService }));

const mockBookmarkStore = vi.hoisted(() => ({
	refresh: vi.fn().mockResolvedValue(undefined),
	subscribe: vi.fn(() => () => {})
}));

vi.mock('../stores/bookmarkStore', () => ({ bookmarkStore: mockBookmarkStore }));
vi.mock('./Login.svelte', () => ({ default: vi.fn() }));
vi.mock('./shell/AppShell.svelte', () => ({ default: vi.fn() }));
vi.mock('./VersionsModal.svelte', () => ({ default: vi.fn() }));
vi.mock('./shell/Toaster.svelte', () => ({ default: vi.fn() }));

const mockStore = vi.hoisted(() => ({
	currentSimfileID: { set: vi.fn() },
	currentDifficulty: { set: vi.fn() }
}));

vi.mock('@dtx/common', async (importOriginal) => {
	const { writable } = await import('svelte/store');
	return {
		...(await importOriginal<typeof import('@dtx/common')>()),
		store: {
			currentSimfileID: mockStore.currentSimfileID,
			currentDifficulty: mockStore.currentDifficulty,
			currentDtxFile: writable(null),
			editorNotes: writable({}),
			currentSoundChip: writable([]),
			measureCount: writable(10),
			currentSimfile: writable(null),
			isPreviewing: writable(false)
		}
	};
});

vi.mock('../stores/editorMappingStore', () => ({
	editorMappingStore: {
		getSongMetadata: vi.fn(),
		getFolderPath: vi.fn()
	}
}));

import DesktopEditor from './DesktopEditor.svelte';
import App from '../App.svelte';
import { __resetPendingTeardownForTests } from './DesktopEditor.svelte';
import { editorMappingStore } from '../stores/editorMappingStore';
import { workspaceStore } from '../stores/workspaceStore';
import Phaser from 'phaser';
import {
	DTXFile,
	SimFile,
	editorSession,
	getFileProvider,
	type LaneMeasureNote
} from '@dtx/common';
import { get } from 'svelte/store';
import { toastStore } from '../stores/toastStore';
import { EventBus as sessionEventBus } from '../../../../../common/src/lib/game/EventBus';
import SessionEventType from '../../../../../common/src/lib/game/EventType';
// The REAL clipboard manager, imported by source path so the game barrel
// (whose Editor extends the real Phaser.Scene) stays mocked out.
import { NoteManager } from '../../../../../common/src/lib/game/scenes/editor/NoteManager';
// The session reads the store module directly, not through the mocked barrel.
import sessionStore from '../../../../../common/src/lib/store';

// Captured before the per-test spies so the connect wrapper can still reach
// the real session connect (and its disconnect) underneath.
const realSessionConnect = editorSession.connect;

const createDeferred = <T>() => {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((promiseResolve, promiseReject) => {
		resolve = promiseResolve;
		reject = promiseReject;
	});

	return { promise, resolve, reject };
};

// jsdom never fires the native `change` a browser sends when an edited field
// loses focus, so a listener stands in for the panel field's commit.
const focusPendingField = (commitEvent: 'blur' | 'change' = 'blur'): HTMLInputElement => {
	const field = document.createElement('input');
	field.addEventListener(commitEvent, () => editorSession.markUnsaved(), { once: true });
	document.body.append(field);
	field.focus();
	return field;
};

const openCharts = () => vi.mocked(editorSession.open).mock.calls.map((call) => call[0]);

const dtxText = '#BPM:120\n#00011:01';

// Mimics the real Editor scene's import: the flat NOTE_IMPORT payload becomes
// the lane-keyed editorNotes store before the next EDITOR_LOADED acknowledges it.
const applyImportToStores = (notes: LaneMeasureNote[], draftMeasureCount?: number) => {
	const grouped: Record<string, LaneMeasureNote[]> = {};
	for (const note of notes) {
		(grouped[note.laneID] ??= []).push(note);
	}
	sessionStore.editorNotes.set(grouped);
	const resolved =
		notes.length > 0
			? Math.max(
					notes.reduce((max, note) => Math.max(max, note.measure), 0) + 1,
					draftMeasureCount || 0
				)
			: draftMeasureCount || get(sessionStore.measureCount);
	sessionStore.measureCount.set(resolved);
};

const completeEditorImport = () => {
	const noteImportListener = (...args: unknown[]) => {
		applyImportToStores(args[0] as LaneMeasureNote[], args[2] as number | undefined);
	};
	sessionEventBus.on(SessionEventType.NOTE_IMPORT, noteImportListener);
	try {
		sessionEventBus.emit(SessionEventType.EDITOR_LOADED);
		sessionEventBus.emit(SessionEventType.EDITOR_LOADED);
		expect(get(editorSession.state).ready).toBe(true);
	} finally {
		sessionEventBus.off(SessionEventType.NOTE_IMPORT, noteImportListener);
	}
};

describe('DesktopEditor', () => {
	let disconnectMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		mockEventBus._reset();
		mockPhaserState.isDestroying = false;
		mockPhaserState.successfulGames = 0;
		__resetPendingTeardownForTests();
		mockPhaserGame.destroy.mockImplementation(() => {
			mockPhaserState.isDestroying = true;
			// Capture the callback synchronously: cleanup always pairs
			// events.once('destroy') with destroy(), and a setTimeout(0)
			// from an earlier unmount must not steal a later mount's
			// callback out of the shared slot when it fires late.
			const cb = mockPhaserGame._takeDestroyCallback();
			setTimeout(() => {
				mockPhaserState.isDestroying = false;
				// Simulate Phaser's DESTROY event firing after async teardown.
				if (cb) cb();
			}, 0);
		});
		// mockReset (not just clear) so a once-queue left by a failed test
		// cannot leak a pending promise into the next test's first call.
		mockDesktopHost.readFile.mockReset();
		mockDesktopHost.readFile.mockResolvedValue({ error: 'not found', content: '' });
		mockDesktopHost.listFiles.mockReset();
		mockDesktopHost.listFiles.mockResolvedValue({ files: [], error: null });
		mockDesktopHost.writeFile.mockReset();
		mockDesktopHost.writeFile.mockResolvedValue({ kind: 'written' });
		mockDesktopHost.pathExists.mockReset();
		// The save guard checks the song folder first; default to present so
		// save-path tests reach their intended assertions.
		mockDesktopHost.pathExists.mockResolvedValue({ exists: true, error: null });
		mockDesktopHost.onWindowCloseRequested.mockReset();
		mockDesktopHost.onWindowCloseRequested.mockResolvedValue(() => {});
		mockDesktopHost.destroyWindow.mockReset();
		mockDesktopHost.destroyWindow.mockResolvedValue(undefined);
		mockDesktopHost.getWorkspaceRoot.mockReset();
		mockDesktopHost.getWorkspaceRoot.mockResolvedValue(null);
		mockDesktopHost.getCurrentWorkspaceRootId.mockReset();
		mockDesktopHost.getCurrentWorkspaceRootId.mockResolvedValue(null);
		mockAuthService.restoreSession.mockReset();
		mockAuthService.restoreSession.mockResolvedValue(undefined);
		mockWorkspaceService.getTransitionGeneration.mockReset();
		mockWorkspaceService.getTransitionGeneration.mockReturnValue(0);
		mockWorkspaceService.isTransitionCurrent.mockReset();
		mockWorkspaceService.isTransitionCurrent.mockReturnValue(true);
		mockWorkspaceService.loadSubWorkspaces.mockReset();
		mockWorkspaceService.loadSubWorkspaces.mockResolvedValue(undefined);
		mockWorkspaceService.loadTreeStructure.mockReset();
		mockWorkspaceService.loadTreeStructure.mockResolvedValue(undefined);
		mockSimFileService.fetchUserSimFiles.mockReset();
		mockSimFileService.fetchUserSimFiles.mockResolvedValue({
			data: [],
			error: null,
			fromCache: false
		});
		workspaceStore.reset();
		// Module-singleton stores must not leak toasts (6s TTL outlives the
		// next test) between tests.
		toastStore.reset();
		vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);

		// Spy through to the real session: connect still performs its
		// handshake bookkeeping while tests can count calls and capture the
		// disconnect the shell must invoke on unmount.
		disconnectMock = vi.fn();
		vi.spyOn(editorSession, 'connect').mockImplementation(() => {
			const disconnect = realSessionConnect();
			return () => {
				disconnectMock();
				disconnect();
			};
		});
		vi.spyOn(editorSession, 'open');
		vi.spyOn(editorSession, 'switchDifficulty');
		vi.spyOn(editorSession, 'reset');

		// The session is a module singleton: levels/current published by the
		// previous test's mount would render a stale picker on this test's
		// first paint (before onMount's reset clears them) and the element a
		// findByRole grabs there is destroyed moments later. Reset it so every
		// test starts from the same empty session a fresh launch would see.
		editorSession.reset();
	});

	afterEach(() => {
		cleanup();
	});

	it('renders the editor header with New Chart when no simFileId', () => {
		render(DesktopEditor);
		expect(screen.getByText(/New Chart/)).toBeInTheDocument();
	});

	it('renders the back button', () => {
		render(DesktopEditor);
		expect(screen.getByRole('button', { name: 'Back to library' })).toBeInTheDocument();
	});

	it('navigates back to workspace when Back button is clicked', async () => {
		render(DesktopEditor);
		await fireEvent.click(screen.getByRole('button', { name: 'Back to library' }));
		expect(window.location.hash).toBe('');
	});

	it('registers validation and import error event listeners on mount', () => {
		render(DesktopEditor);
		expect(mockEventBus.on).toHaveBeenCalledWith('validation-error', expect.any(Function));
		expect(mockEventBus.on).toHaveBeenCalledWith('note-import-error', expect.any(Function));
	});

	it('displays validation error when event is emitted and auto-hides it', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		render(DesktopEditor);

		mockEventBus.emit('validation-error', 'Invalid note position');
		await waitFor(() => {
			expect(screen.getByText('Invalid note position')).toBeInTheDocument();
		});

		vi.advanceTimersByTime(5000);
		await waitFor(() => {
			expect(screen.queryByText('Invalid note position')).toBeNull();
		});
		vi.useRealTimers();
	});

	it('removes the validation and import error listeners on destroy', () => {
		const { unmount } = render(DesktopEditor);
		unmount();
		expect(mockEventBus.off).toHaveBeenCalledWith('validation-error', expect.any(Function));
		expect(mockEventBus.off).toHaveBeenCalledWith('note-import-error', expect.any(Function));
	});

	it('connects the editor session synchronously on mount, before any await', () => {
		// onMount runs synchronously during render; its first statement is
		// editorSession.connect(), ahead of pendingPhaserTeardown/tick and
		// every host call. An await-first connect would not have run yet.
		render(DesktopEditor);
		expect(editorSession.connect).toHaveBeenCalledTimes(1);
	});

	it('disconnects the editor session on unmount', () => {
		const { unmount } = render(DesktopEditor);
		unmount();
		expect(disconnectMock).toHaveBeenCalledTimes(1);
	});

	it('clears the previous chart before the Phaser teardown window on remount', async () => {
		workspaceStore.setPath('/songs');
		mockDesktopHost.listFiles.mockResolvedValue({
			files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
			error: null
		});
		mockDesktopHost.readFile.mockResolvedValue({
			kind: 'text',
			error: null,
			content: dtxText
		});

		const first = render(DesktopEditor);
		await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
		// current lands during open's applyLevel, before Phaser boots — wait
		// for the game so unmount actually registers a pending teardown.
		await waitFor(() => expect(Phaser.Game).toHaveBeenCalled());
		expect(get(editorSession.state).levels.map((level) => level.id)).toEqual([
			'ext.dtx',
			'adv.dtx'
		]);

		// Park the teardown: destroy never emits 'destroy', so
		// pendingPhaserTeardown stays pending until the test releases it —
		// the same up-to-5s window a real remount can sit in.
		mockPhaserGame.destroy.mockImplementation(() => {});
		first.unmount();

		const second = render(DesktopEditor);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));

		// onMount's synchronous reset has already run: the session holds no
		// levels and no current chart even though the teardown await is
		// still pending and open has not been called again. Without the
		// early reset the previous chart's picker would stay interactive
		// for the whole teardown window.
		expect(get(editorSession.state).levels).toEqual([]);
		expect(get(editorSession.state).current).toBeNull();
		await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
		expect(editorSession.open).toHaveBeenCalledTimes(1);

		// Still empty after macrotasks — the teardown window remains open.
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(get(editorSession.state).levels).toEqual([]);
		expect(screen.queryByRole('combobox')).toBeNull();
		expect(editorSession.open).toHaveBeenCalledTimes(1);

		// Release the destroy event: mount B's load proceeds and opens its
		// own chart — same folder here, so this proves ordering, not content.
		mockPhaserGame._takeDestroyCallback()?.();
		await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
		await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument());
		second.unmount();
	});

	it('starts the Editor scene directly without a menu selector', async () => {
		render(DesktopEditor);
		await waitFor(() => {
			expect(Phaser.Game).toHaveBeenCalled();
		});

		const config = (Phaser.Game as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as {
			scene: { key: string }[];
		};
		expect(config.scene.map((scene) => scene.key)).toEqual(['Preloader', 'Editor', 'Preview']);
	});

	it('destroys the Phaser game on unmount', async () => {
		const { unmount } = render(DesktopEditor);
		await waitFor(() => {
			expect(Phaser.Game).toHaveBeenCalled();
		});
		unmount();
		expect(mockPhaserGame.destroy).toHaveBeenCalledWith(true);
	});

	it('does not finish a stale editor initialization after unmount', async () => {
		workspaceStore.setPath('/test/workspace');
		const pendingWorkspaceLoad = createDeferred<{ files: []; error: null }>();
		mockDesktopHost.listFiles.mockReturnValueOnce(pendingWorkspaceLoad.promise);

		const { unmount } = render(DesktopEditor);
		await waitFor(() => {
			expect(mockDesktopHost.listFiles).toHaveBeenCalledWith('/test/workspace');
		});

		unmount();
		pendingWorkspaceLoad.resolve({ files: [], error: null });
		await Promise.resolve();
		await Promise.resolve();

		expect(Phaser.Game).not.toHaveBeenCalled();
		expect(console.error).not.toHaveBeenCalled();
	});

	it('waits for a previous Phaser game teardown before booting a remounted editor', async () => {
		const firstRender = render(DesktopEditor);
		await waitFor(() => {
			expect(mockPhaserState.successfulGames).toBe(1);
		});

		firstRender.unmount();
		const secondRender = render(DesktopEditor);
		await waitFor(() => {
			expect(mockPhaserState.successfulGames).toBe(2);
		});
		expect(screen.queryByText(/Initializing editor/)).toBeNull();

		secondRender.unmount();
	});

	it('resolves pendingPhaserTeardown via the 5s safety timeout when destroy never fires', async () => {
		// Cover the safety timeout added in dac8f7d1: if Phaser's 'destroy'
		// event never emits (scene throw during shutdown, WebGL context loss),
		// the teardown promise must still resolve so a later remount boots.
		vi.useFakeTimers({ shouldAdvanceTime: true });

		// Override destroy to NOT fire the destroy callback, simulating a
		// hung teardown.
		mockPhaserGame.destroy.mockImplementation(() => {
			mockPhaserState.isDestroying = true;
		});

		const firstRender = render(DesktopEditor);
		await waitFor(() => {
			expect(mockPhaserState.successfulGames).toBe(1);
		});

		firstRender.unmount();
		// At this point pendingPhaserTeardown is chained to a promise that only
		// resolves via the 5s timeout. Advance past it, then mark the game as
		// fully torn down (the real Phaser would be gone by now).
		vi.advanceTimersByTime(5000);
		mockPhaserState.isDestroying = false;

		const secondRender = render(DesktopEditor);
		await waitFor(() => {
			expect(mockPhaserState.successfulGames).toBe(2);
		});

		secondRender.unmount();
		vi.useRealTimers();
	});

	it('resolves pendingPhaserTeardown when destroy throws synchronously', async () => {
		// If Phaser's destroy() throws synchronously (scene error during
		// shutdown), the teardown promise must still resolve so a later
		// remount boots instead of awaiting a rejected promise forever.
		mockPhaserGame.destroy.mockImplementation(() => {
			mockPhaserState.isDestroying = true;
			throw new Error('boom during destroy');
		});

		const firstRender = render(DesktopEditor);
		await waitFor(() => {
			expect(mockPhaserState.successfulGames).toBe(1);
		});

		firstRender.unmount();
		// Synchronous throw resolves teardown immediately; no timeout needed.
		mockPhaserState.isDestroying = false;

		const secondRender = render(DesktopEditor);
		await waitFor(() => {
			expect(mockPhaserState.successfulGames).toBe(2);
		});
		expect(screen.queryByText(/Initializing editor/)).toBeNull();

		secondRender.unmount();
	});

	it('clears the validation error auto-hide timeout on unmount', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const { unmount } = render(DesktopEditor);

		mockEventBus.emit('validation-error', 'Bad note');
		await waitFor(() => {
			expect(screen.getByText('Bad note')).toBeInTheDocument();
		});

		// Unmount before the 5s auto-hide fires; the timeout must be cleared
		// so it does not run on a destroyed component.
		unmount();
		vi.advanceTimersByTime(5000);
		vi.useRealTimers();
		// No throw / no console error means the timeout was cleared.
	});

	it('handles a double unmount without throwing or double-destroying the game', async () => {
		const { unmount } = render(DesktopEditor);
		await waitFor(() => {
			expect(Phaser.Game).toHaveBeenCalled();
		});
		unmount();
		// Second unmount must be a no-op (game already nulled).
		expect(() => unmount()).not.toThrow();
		expect(mockPhaserGame.destroy).toHaveBeenCalledTimes(1);
	});

	it('persists sidebar width to localStorage and restores it on remount', async () => {
		vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
			key === 'desktop_editor_sidebar_width' ? '240' : null
		);
		const first = render(DesktopEditor);
		const sidebar = screen.getByLabelText('Resize sidebar');
		expect(sidebar.parentElement?.style.width).toBe('240px');

		// Drag to a new width and confirm it is written to localStorage.
		await fireEvent.mouseDown(sidebar, { clientX: 240 });
		await fireEvent.mouseMove(document, { clientX: 200 });
		await fireEvent.mouseUp(document);
		expect(localStorage.setItem).toHaveBeenCalledWith('desktop_editor_sidebar_width', '200');

		first.unmount();

		// Remount and confirm the persisted width is restored from localStorage.
		vi.spyOn(localStorage, 'getItem').mockImplementation((key) =>
			key === 'desktop_editor_sidebar_width' ? '200' : null
		);
		const second = render(DesktopEditor);
		const restoredSidebar = screen.getByLabelText('Resize sidebar');
		expect(restoredSidebar.parentElement?.style.width).toBe('200px');
		second.unmount();
	});

	it('leaves room for every lane at the minimum window width and offers the dock on demand', async () => {
		vi.stubGlobal('innerWidth', 640);
		try {
			render(DesktopEditor);
			await fireEvent.click(screen.getByTitle('Expand dock'));
			expect(screen.getByRole('button', { name: 'Chart Info' })).toBeVisible();
			await fireEvent.click(screen.getByTitle('Collapse dock'));
			expect(screen.queryByRole('button', { name: 'Chart Info' })).toBeNull();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('collapses and expands the sidebar via keyboard', async () => {
		render(DesktopEditor);
		const resizeHandle = screen.getByLabelText('Resize sidebar');

		// Press Enter to collapse
		await fireEvent.keyDown(resizeHandle, { key: 'Enter' });
		// Now Chart Info button should be hidden (collapsed state)
		expect(screen.queryByRole('button', { name: /Chart Info/i })).toBeNull();

		// Click on collapsed sidebar to expand
		const collapsedHandle = screen.getByTitle('Expand dock');
		await fireEvent.click(collapsedHandle);
		expect(screen.getByRole('button', { name: /Chart Info/i })).toBeInTheDocument();
	});

	it('keeps the dock mounted while collapsed so its state survives expansion', async () => {
		const { container } = render(DesktopEditor);
		const dockBefore = container.querySelector('.editor-dock');
		expect(dockBefore).not.toBeNull();

		await fireEvent.keyDown(screen.getByLabelText('Resize sidebar'), { key: 'Enter' });
		const dockCollapsed = container.querySelector('.editor-dock');
		expect(dockCollapsed).toBe(dockBefore);
		expect(dockCollapsed).not.toBeVisible();

		await fireEvent.click(screen.getByTitle('Expand dock'));
		expect(container.querySelector('.editor-dock')).toBe(dockBefore);
		expect(screen.getByRole('button', { name: /Chart Info/i })).toBeVisible();
	});

	it('lets the editor sidebar be dragged to a compact width before collapsing', async () => {
		render(DesktopEditor);
		const resizeHandle = screen.getByLabelText('Resize sidebar');

		await fireEvent.mouseDown(resizeHandle, { clientX: 320 });
		await fireEvent.mouseMove(document, { clientX: 120 });
		await fireEvent.mouseUp(document);

		expect(resizeHandle.parentElement?.style.width).toBe('120px');
		expect(screen.getByRole('button', { name: /Chart Info/i })).toBeInTheDocument();
	});

	it('handles initialization error gracefully without crashing', async () => {
		mockDesktopHost.listFiles.mockRejectedValue(new Error('IPC failed'));
		render(DesktopEditor);
		// Should not throw, just log error
		await waitFor(() => {
			expect(screen.queryByText(/Initializing editor/)).toBeNull();
		});
	});

	it('surfaces a visible chart load error when list-files returns an error', async () => {
		// The hydrated workspace display path triggers loadChartFromPath on mount.
		workspaceStore.setPath('/test/workspace');
		mockDesktopHost.listFiles.mockResolvedValue({ files: [], error: 'permission-denied' });
		render(DesktopEditor);

		await waitFor(() => {
			expect(screen.getByText(/Could not load chart files/)).toBeInTheDocument();
		});
	});

	it('shows simFileId in header when provided', () => {
		render(DesktopEditor, { props: { simFileId: 'test-song-42' } });
		expect(screen.getByText(/test-song-42/)).toBeInTheDocument();
	});

	it('initializes safely when the editor hash is malformed', async () => {
		// decodeURIComponent throws on a bare '%'. The throw must stay inside
		// onMount's guarded block: connect() and the EventBus listener are
		// already live and only the returned cleanup releases them, so an
		// escape would leak the session connection and leave the component
		// uninitialized.
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const resetsBefore = vi.mocked(editorSession.reset).mock.calls.length;
		const { unmount } = render(DesktopEditor, { props: { simFileId: '%' } });

		expect(editorSession.connect).toHaveBeenCalledTimes(1);
		expect(vi.mocked(editorSession.reset).mock.calls.length).toBe(resetsBefore + 1);
		await waitFor(() => {
			expect(screen.getByText(/Could not initialize the desktop editor/)).toBeInTheDocument();
		});
		expect(consoleError).toHaveBeenCalled();

		// The editor shell still boots and the cleanup is registered.
		await waitFor(() => expect(Phaser.Game).toHaveBeenCalled());
		unmount();
		expect(disconnectMock).toHaveBeenCalledTimes(1);
		expect(mockEventBus.off).toHaveBeenCalledWith('validation-error', expect.any(Function));
		consoleError.mockRestore();
	});

	describe('loadChartFromPath', () => {
		it('opens the priority-first level with filename-keyed levels and localSamplePaths', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: ['nov.dtx', 'readme.txt', 'bas.dtx', 'real.dtx', 'ext.dtx'].map(
					(fileName) => ({
						fileName
					})
				)
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(editorSession.reset).toHaveBeenCalledWith(expect.any(DTXFile));
			const chart = openCharts()[0];
			expect(chart.localSamplePaths).toBe(true);
			expect(chart.simfile).toBeNull();
			// The session caches the parsed chart on level.dtx, so assert the
			// fields the shell passed rather than the whole level object.
			expect(
				chart.levels.map((level) => ({
					id: level.id,
					label: level.label,
					fileName: level.fileName
				}))
			).toEqual([
				{ id: 'real.dtx', label: 'real', fileName: 'real.dtx' },
				{ id: 'ext.dtx', label: 'ext', fileName: 'ext.dtx' },
				{ id: 'bas.dtx', label: 'bas', fileName: 'bas.dtx' },
				{ id: 'nov.dtx', label: 'nov', fileName: 'nov.dtx' }
			]);

			// The picker lists every level in priority order with the
			// priority-first file selected.
			const selector = await screen.findByRole('combobox');
			expect(selector).toHaveValue('real.dtx');
			expect(
				within(selector)
					.getAllByRole('option')
					.map((option) => (option as HTMLOptionElement).value)
			).toEqual(['real.dtx', 'ext.dtx', 'bas.dtx', 'nov.dtx']);
		});

		it('reads a listed SET.def through the provider and passes the SimFile to open', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'SET.def' }, { fileName: 'ext.dtx' }, { fileName: 'mas.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path.endsWith('SET.def')
					? {
							kind: 'text',
							error: null,
							content: '#TITLE Test Song\n#L1LABEL:Basic\n#L1FILE:ext.dtx'
						}
					: { kind: 'text', error: null, content: dtxText }
			);

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/SET.def');
			const chart = openCharts()[0];
			expect(chart.simfile).toBeInstanceOf(SimFile);
			expect(chart.simfile?.title).toBe('Test Song');
			// mas.dtx outranks ext.dtx in the priority list.
			expect(chart.levels.map((level) => level.id)).toEqual(['mas.dtx', 'ext.dtx']);
		});

		it('reads a lowercase set.def listing entry', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'set.def' }, { fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path.endsWith('set.def')
					? { kind: 'text', error: null, content: '#TITLE Lower Song' }
					: { kind: 'text', error: null, content: dtxText }
			);

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/set.def');
			expect(openCharts()[0].simfile).toBeInstanceOf(SimFile);
		});

		it('passes a null simfile and never reads SET.def when the listing has no entry', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'mas.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(openCharts()[0].simfile).toBeNull();
			const defReads = mockDesktopHost.readFile.mock.calls.filter(([path]) =>
				/set\.def$/i.test(String(path))
			);
			expect(defReads).toHaveLength(0);
		});

		it('passes a null simfile when the listed SET.def cannot be read', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'SET.def' }, { fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path.endsWith('SET.def')
					? { kind: 'error', error: 'denied', content: '' }
					: { kind: 'text', error: null, content: dtxText }
			);

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(openCharts()[0].simfile).toBeNull();
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
		});

		it('passes a null simfile when SET.def parsing fails and still opens the chart', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'SET.def' }, { fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path.endsWith('SET.def')
					? { kind: 'text', error: null, content: '#TITLE Broken' }
					: { kind: 'text', error: null, content: dtxText }
			);
			const parseHeader = vi
				.spyOn(SimFile.prototype, 'parseHeader')
				.mockRejectedValueOnce(new Error('bad def'));

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(openCharts()[0].simfile).toBeNull();
			parseHeader.mockRestore();
		});

		it('opens an arbitrary DTX filename in the workspace without a song mapping', async () => {
			workspaceStore.setPath('/workspace');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'Song 9.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path === '/workspace/Song 9.dtx'
					? { kind: 'text', error: null, content: '#BPM:135\n#00113:02' }
					: { kind: 'error', error: 'not found', content: '' }
			);

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			// Same level.dtx cache mutation as above — compare stable fields.
			expect(
				openCharts()[0].levels.map((level) => ({
					id: level.id,
					label: level.label,
					fileName: level.fileName
				}))
			).toEqual([{ id: 'Song 9.dtx', label: 'Song 9', fileName: 'Song 9.dtx' }]);
			await waitFor(() => expect(get(editorSession.state).current).toBe('Song 9.dtx'));
		});

		it('loads SET.def and DTX files from the mapped folder path', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/test-song',
				songName: 'Test Song'
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'SET.def' }, { fileName: 'ext.dtx' }, { fileName: 'mas.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('SET.def')) {
					return { kind: 'text', error: null, content: '#TITLE Test Song' };
				}
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: dtxText };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});

			render(DesktopEditor, { props: { simFileId: 'test-song-42' } });

			await waitFor(() =>
				expect(mockDesktopHost.listFiles).toHaveBeenCalledWith('/songs/test-song')
			);
			await waitFor(() =>
				expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/test-song/SET.def')
			);
			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			const chart = openCharts()[0];
			expect(chart.simfile).toBeInstanceOf(SimFile);
			expect(chart.levels.map((level) => level.id)).toEqual(['mas.dtx', 'ext.dtx']);
		});

		it('reads SET.def through the provider for Windows backslash folder paths', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: 'C:\\songs\\win-song',
				songName: ''
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('SET.def')) {
					return { kind: 'text', error: null, content: '#TITLE Win Song' };
				}
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: dtxText };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'SET.def' }, { fileName: 'ext.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'win-song' } });

			await waitFor(() => {
				expect(mockDesktopHost.readFile).toHaveBeenCalledWith(
					'C:\\songs\\win-song\\SET.def'
				);
			});
			await waitFor(() => {
				expect(screen.getByText(/· win-song/)).toBeInTheDocument();
			});
		});

		it('preserves literal backslashes in POSIX folder paths', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/AC\\DC',
				songName: ''
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('SET.def')) {
					return { kind: 'text', error: null, content: '#TITLE ACDC' };
				}
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: dtxText };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'SET.def' }, { fileName: 'ext.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'acdc-song' } });

			await waitFor(() => {
				expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/AC\\DC/SET.def');
			});
			await waitFor(() => {
				expect(screen.getByText(/· AC\\DC/)).toBeInTheDocument();
			});
		});

		it('reads a listed backslash filename literally through the provider', async () => {
			// The chart name comes from the native listing, so the provider must
			// resolve it literally: `AC\DC.dtx` is one POSIX directory entry and
			// the normalized `AC/DC.dtx` path must never be requested.
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'AC\\DC.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) =>
				filePath === '/songs/AC\\DC.dtx'
					? { kind: 'text', error: null, content: dtxText }
					: { kind: 'error', error: 'not found', content: '' }
			);

			render(DesktopEditor);

			await waitFor(() => expect(get(editorSession.state).current).toBe('AC\\DC.dtx'));
			expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/AC\\DC.dtx');
			expect(mockDesktopHost.readFile).not.toHaveBeenCalledWith('/songs/AC/DC.dtx');
		});

		it('resolves an authored backslash sample path to the nested file even when a literal root file shares the spelling', async () => {
			// The listing contains a literal `sound\kick.wav` root entry, but
			// sample reads are authored #WAV/#PATH_WAV references — never
			// listing-derived — so only the chart name may be registered for
			// literal resolution. `sound\kick.wav` must keep separator
			// semantics and open the nested `sound/kick.wav`, not the root file.
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'song.dtx' }, { fileName: 'sound\\kick.wav' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath === '/songs/song.dtx') {
					return { kind: 'text', error: null, content: dtxText };
				}
				if (filePath === '/songs/sound/kick.wav') {
					return { kind: 'binary', error: null, content: new Uint8Array([1, 2, 3]) };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});

			render(DesktopEditor);
			await waitFor(() => expect(get(editorSession.state).current).toBe('song.dtx'));

			// What Preview/SoundTab do for a `#WAV01: sound\kick.wav` chip.
			const sample = await getFileProvider().getFile(null, 'sound\\kick.wav');
			expect(sample).toBeInstanceOf(File);
			expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/sound/kick.wav');
			expect(mockDesktopHost.readFile).not.toHaveBeenCalledWith('/songs/sound\\kick.wav');
		});

		it('opens a DTX file delivered as Uint8Array binary content', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'binary',
				error: null,
				content: new Uint8Array([0x23, 0x54, 0x49, 0x54, 0x4c, 0x45]) // "#TITLE"
			});

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
		});

		it('opens a DTX file delivered as ArrayBuffer binary content', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'binary',
				error: null,
				content: new Uint8Array([0x23, 0x54, 0x49, 0x54, 0x4c, 0x45]).buffer
			});

			render(DesktopEditor);

			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
		});

		it('keeps the editor open when the song folder is missing', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue(null);
			vi.mocked(editorMappingStore.getFolderPath).mockReturnValue(null);
			mockDesktopHost.listFiles.mockResolvedValue({ files: [], error: null });

			render(DesktopEditor, { props: { simFileId: 'error-song' } });

			// Should not crash, should show the editor
			await waitFor(() => {
				expect(screen.queryByText(/Initializing editor/)).toBeNull();
			});
		});

		it('reports when the song folder has no DTX files', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/empty',
				songName: 'Empty'
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'readme.txt' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'empty-song' } });

			await waitFor(() => {
				expect(
					screen.getByText('No DTX files found in the song folder.')
				).toBeInTheDocument();
			});
			expect(editorSession.open).not.toHaveBeenCalled();
		});
	});

	describe('switchChartDifficulty', () => {
		const mountTwoLevelFolder = async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }, { fileName: 'bas.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			const view = render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(selector).toHaveValue('ext.dtx'));
			return { ...view, selector };
		};

		it('forwards picker changes to editorSession.switchDifficulty', async () => {
			const { selector } = await mountTwoLevelFolder();

			await fireEvent.change(selector, { target: { value: 'adv.dtx' } });

			expect(vi.mocked(editorSession.switchDifficulty)).toHaveBeenCalledWith('adv.dtx');
			await waitFor(() => expect(selector).toHaveValue('adv.dtx'));
			expect(get(editorSession.state).current).toBe('adv.dtx');
		});

		it('keeps the picker visible with every level and recovers by reopening the selected level when the first chart fails', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'real.dtx' }, { fileName: 'ext.dtx' }, { fileName: 'bas.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path.endsWith('real.dtx')
					? { kind: 'error', error: 'denied', content: '' }
					: { kind: 'text', error: null, content: dtxText }
			);

			render(DesktopEditor);

			// The shell owns the folder listing, so a rejected open still leaves
			// the full picker on screen even though the session stays empty.
			await waitFor(() =>
				expect(screen.getByText(/Could not load real\.dtx/)).toBeInTheDocument()
			);
			const selector = screen.getByRole('combobox');
			expect(selector).toBeVisible();
			expect((selector as HTMLSelectElement).selectedIndex).toBe(-1);
			expect(get(editorSession.state).levels).toEqual([]);
			expect(
				within(selector)
					.getAllByRole('option')
					.map((option) => (option as HTMLOptionElement).value)
			).toEqual(['real.dtx', 'ext.dtx', 'bas.dtx']);

			// A failed manual pick with no committed chart also clears, so the
			// same file remains retryable after the read is fixed.
			await fireEvent.change(selector, { target: { value: 'real.dtx' } });
			expect(vi.mocked(editorSession.open)).toHaveBeenCalledTimes(2);
			expect(openCharts()[1]).toEqual(
				expect.objectContaining({ initialLevelId: 'real.dtx' })
			);
			const openResult = vi.mocked(editorSession.open).mock.results.at(-1);
			if (openResult?.type !== 'return') {
				throw new Error('open did not return a promise');
			}
			await expect(openResult.value).rejects.toThrow('Could not read real.dtx');
			expect((selector as HTMLSelectElement).selectedIndex).toBe(-1);

			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			await fireEvent.change(selector, { target: { value: 'real.dtx' } });

			expect(vi.mocked(editorSession.open)).toHaveBeenCalledTimes(3);
			expect(openCharts()[2]).toEqual(
				expect.objectContaining({ initialLevelId: 'real.dtx' })
			);
			expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
			await waitFor(() => expect(selector).toHaveValue('real.dtx'));
			expect(get(editorSession.state).current).toBe('real.dtx');
		});

		it('returns the selector to the current chart when a later switch fails', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path.endsWith('adv.dtx')
					? { kind: 'error', error: 'denied', content: '' }
					: { kind: 'text', error: null, content: dtxText }
			);

			render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(selector).toHaveValue('ext.dtx'));
			// The selector value alone does not prove the session opened ext;
			// wait for the session's current chart before switching away.
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));

			await fireEvent.change(selector, { target: { value: 'adv.dtx' } });

			await waitFor(() => {
				expect(screen.getByText(/Could not load adv\.dtx/)).toBeInTheDocument();
				expect(selector).toHaveValue('ext.dtx');
			});
		});

		it('rolls the picker back synchronously when the editor rejects an import', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});

			render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));

			let importCount = 0;
			const noteImportListener = () => {
				importCount++;
				if (importCount === 2) {
					sessionEventBus.emit(SessionEventType.NOTE_IMPORT_ERROR, 'import failed');
				}
			};
			// The real session rollback listener was registered by connect()
			// before this bridge, so the mock bus reaches DesktopEditor in the
			// same listener order production has.
			const bridgeImportError = () => mockEventBus.emit('note-import-error', 'import failed');
			sessionEventBus.on(SessionEventType.NOTE_IMPORT, noteImportListener);
			sessionEventBus.on(SessionEventType.NOTE_IMPORT_ERROR, bridgeImportError);
			try {
				sessionEventBus.emit(SessionEventType.EDITOR_LOADED);
				sessionEventBus.emit(SessionEventType.EDITOR_LOADED);
				expect(get(editorSession.state).ready).toBe(true);

				await fireEvent.change(selector, { target: { value: 'adv.dtx' } });

				await waitFor(() => expect(importCount).toBe(2));
				await waitFor(() => expect(selector).toHaveValue('ext.dtx'));
			} finally {
				sessionEventBus.off(SessionEventType.NOTE_IMPORT, noteImportListener);
				sessionEventBus.off(SessionEventType.NOTE_IMPORT_ERROR, bridgeImportError);
			}
		});

		it('drops a stale folder load whose listFiles rejects after unmount', async () => {
			workspaceStore.setPath('/songs');
			const pendingA = createDeferred<never>();
			const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
			mockDesktopHost.listFiles.mockReturnValueOnce(pendingA.promise).mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});

			const first = render(DesktopEditor);
			await waitFor(() => expect(mockDesktopHost.listFiles).toHaveBeenCalledWith('/songs'));
			first.unmount();

			const second = render(DesktopEditor);
			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			expect(openCharts()[0].levels.map((level) => level.id)).toEqual(['ext.dtx', 'adv.dtx']);
			const resetsBeforeStaleSettle = vi.mocked(editorSession.reset).mock.calls.length;

			// A's listFiles rejects only now: its catch must bail on `mounted`
			// before console.error/chartLoadError — a missing guard would log
			// 'Error loading chart from path:' for the dead shell. Assert
			// before mockRestore: restoring first clears the recorded calls
			// and would make the console.error check vacuous.
			pendingA.reject(new Error('stale folder failure'));
			await pendingA.promise.catch(() => {});
			await new Promise((resolve) => setTimeout(resolve, 0));
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(editorSession.open).toHaveBeenCalledTimes(1);
			expect(vi.mocked(editorSession.reset).mock.calls.length).toBe(resetsBeforeStaleSettle);
			expect(screen.queryByText(/Could not load/)).toBeNull();
			expect(
				consoleError.mock.calls.filter(
					([message]) => message === 'Error loading chart from path:'
				)
			).toHaveLength(0);
			consoleError.mockRestore();
			second.unmount();
		});

		it('drops a stale folder load whose listFiles resolves after unmount', async () => {
			workspaceStore.setPath('/songs');
			const pendingA = createDeferred<{
				files: Array<{ fileName: string }>;
				error: null;
			}>();
			mockDesktopHost.listFiles.mockReturnValueOnce(pendingA.promise).mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});

			const first = render(DesktopEditor);
			await waitFor(() => expect(mockDesktopHost.listFiles).toHaveBeenCalledWith('/songs'));
			first.unmount();

			const second = render(DesktopEditor);
			await waitFor(() => expect(editorSession.open).toHaveBeenCalledTimes(1));
			const resetsBeforeStaleSettle = vi.mocked(editorSession.reset).mock.calls.length;

			// A's listFiles resolves only now: its continuation must bail on
			// `mounted` before registering the listing, reading SET.def,
			// building levels or calling open — the dead shell's folder must
			// not overwrite B's chart.
			pendingA.resolve({ files: [{ fileName: 'stale.dtx' }], error: null });
			await pendingA.promise;
			await new Promise((resolve) => setTimeout(resolve, 0));
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(editorSession.open).toHaveBeenCalledTimes(1);
			expect(openCharts()[0].levels.map((level) => level.id)).toEqual(['ext.dtx', 'adv.dtx']);
			expect(vi.mocked(editorSession.reset).mock.calls.length).toBe(resetsBeforeStaleSettle);
			expect(screen.queryByText(/Could not load/)).toBeNull();
			second.unmount();
		});

		it('disconnects the session when unmounted during a difficulty switch', async () => {
			workspaceStore.setPath('/songs');
			const pendingAdv = createDeferred<{ kind: 'text'; content: string; error: null }>();
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) => {
				if (path.endsWith('adv.dtx')) return pendingAdv.promise;
				return { kind: 'text', error: null, content: dtxText };
			});

			const { unmount } = render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(selector).toHaveValue('ext.dtx'));
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));

			await fireEvent.change(selector, { target: { value: 'adv.dtx' } });
			await waitFor(() =>
				expect(vi.mocked(editorSession.switchDifficulty)).toHaveBeenCalledWith('adv.dtx')
			);

			unmount();
			expect(disconnectMock).toHaveBeenCalled();

			pendingAdv.resolve({ kind: 'text', content: '#BPM:200\n#00013:02', error: null });
			await pendingAdv.promise;
			await new Promise((resolve) => setTimeout(resolve, 0));
			// The stale switch wrote nothing: ext.dtx remains the open chart.
			expect(get(editorSession.state).current).toBe('ext.dtx');
		});
	});

	describe('save', () => {
		const mountOpenChart = async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			mockDesktopHost.writeFile.mockResolvedValue({ kind: 'written' });
			render(DesktopEditor);
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
			completeEditorImport();
		};

		it('saves with Ctrl+S through the save target and clears the unsaved state', async () => {
			await mountOpenChart();
			editorSession.markUnsaved();
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);

			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });

			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalled());
			const [path, content, allowReplace] = mockDesktopHost.writeFile.mock.calls[0];
			expect(path).toBe('/songs/ext.dtx');
			expect(allowReplace).toBe(true);
			const written = String.fromCharCode(...(content as number[]));
			expect(written).toContain('#BPM:120');
			expect(written).toContain('#00011:');
			expect(get(editorSession.state).hasUnsavedChanges).toBe(false);
		});

		it('saves with Cmd+S', async () => {
			await mountOpenChart();
			editorSession.markUnsaved();

			await fireEvent.keyDown(window, { key: 's', metaKey: true });

			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalled());
			expect(get(editorSession.state).hasUnsavedChanges).toBe(false);
		});

		it('shows one error notification when the save fails and keeps the chart unsaved', async () => {
			await mountOpenChart();
			editorSession.markUnsaved();
			mockDesktopHost.writeFile.mockRejectedValue(new Error('disk full'));
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });

			await waitFor(() => expect(errors).toHaveLength(1));
			expect(errors[0]).toContain('disk full');
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);
			unsubscribe();
		});

		it('reports a failed coalesced save once for repeated shortcut presses', async () => {
			await mountOpenChart();
			editorSession.markUnsaved();
			const firstWrite = createDeferred<{ kind: 'written' }>();
			mockDesktopHost.writeFile
				.mockImplementationOnce(() => firstWrite.promise)
				.mockRejectedValueOnce(new Error('disk full'));
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			firstWrite.resolve({ kind: 'written' });

			await waitFor(() => expect(errors).toHaveLength(1));
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain('disk full');
			unsubscribe();
		});

		it('commits the field being typed in before saving and keeps the cursor there', async () => {
			await mountOpenChart();
			const field = focusPendingField();
			const save = vi.spyOn(editorSession, 'save');
			let unsavedAtSave = false;
			save.mockImplementationOnce(async () => {
				unsavedAtSave = get(editorSession.state).hasUnsavedChanges;
			});

			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });

			expect(save).toHaveBeenCalledTimes(1);
			expect(unsavedAtSave).toBe(true);
			expect(field).toHaveFocus();
			save.mockRestore();
			field.remove();
		});

		it('emits the field commit itself when the browser skips change on blur', async () => {
			await mountOpenChart();
			const field = focusPendingField('change');
			await fireEvent.input(field, { target: { value: '25' } });
			const save = vi.spyOn(editorSession, 'save');
			let unsavedAtSave = false;
			save.mockImplementationOnce(async () => {
				unsavedAtSave = get(editorSession.state).hasUnsavedChanges;
			});

			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });

			expect(save).toHaveBeenCalledTimes(1);
			expect(unsavedAtSave).toBe(true);
			expect(field).toHaveFocus();
			save.mockRestore();
			field.remove();
		});

		it('does not emit a synthetic change for an unchanged focused input or after it is committed', async () => {
			await mountOpenChart();
			const field = document.createElement('input');
			field.type = 'number';
			field.value = '10';
			let changes = 0;
			field.addEventListener('change', () => {
				changes++;
			});
			document.body.append(field);
			field.focus();
			const save = vi.spyOn(editorSession, 'save').mockResolvedValue();

			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });
			expect(changes).toBe(0);

			await fireEvent.input(field, { target: { value: '25' } });
			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });
			expect(changes).toBe(1);

			// Second save without another edit (even if a handler resets the value
			// asynchronously, as validation does on Measures) must not re-fire.
			field.value = '10';
			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });
			expect(changes).toBe(1);

			expect(field).toHaveFocus();
			save.mockRestore();
			field.remove();
		});

		it('does not emit a synthetic change for a focused file input', async () => {
			await mountOpenChart();
			const field = document.createElement('input');
			field.type = 'file';
			let changes = 0;
			field.addEventListener('change', () => {
				changes++;
			});
			document.body.append(field);
			field.focus();
			const save = vi.spyOn(editorSession, 'save').mockResolvedValue();

			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });

			expect(changes).toBe(0);
			save.mockRestore();
			field.remove();
		});

		it('does not reload the chart when Ctrl+S runs with the difficulty picker focused and no edits', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(selector).toHaveValue('ext.dtx'));
			const save = vi.spyOn(editorSession, 'save').mockResolvedValue();

			selector.focus();
			await fireEvent.keyDown(selector, { key: 's', ctrlKey: true });

			expect(save).toHaveBeenCalledTimes(1);
			expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
			save.mockRestore();
		});

		it('does not open the save prompt when Ctrl+S runs with the difficulty picker focused and unsaved edits', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(selector).toHaveValue('ext.dtx'));
			editorSession.markUnsaved();
			const save = vi.spyOn(editorSession, 'save').mockResolvedValue();

			selector.focus();
			await fireEvent.keyDown(selector, { key: 's', ctrlKey: true });

			expect(save).toHaveBeenCalledTimes(1);
			expect(screen.queryByTestId('save-prompt')).not.toBeInTheDocument();
			expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
			save.mockRestore();
		});

		it('does not emit a second field commit when the browser already fired change', async () => {
			await mountOpenChart();
			const field = document.createElement('input');
			let commits = 0;
			field.addEventListener('change', () => {
				commits++;
				editorSession.markUnsaved();
			});
			field.addEventListener(
				'blur',
				() => field.dispatchEvent(new Event('change', { bubbles: true })),
				{ once: true }
			);
			document.body.append(field);
			field.focus();
			await fireEvent.input(field, { target: { value: '25' } });
			const save = vi.spyOn(editorSession, 'save').mockImplementationOnce(async () => {});

			await fireEvent.keyDown(field, { key: 's', ctrlKey: true });

			expect(commits).toBe(1);
			expect(field).toHaveFocus();
			save.mockRestore();
			field.remove();
		});

		it('enables Save only once a chart file is open', async () => {
			render(DesktopEditor);
			expect(screen.getByTestId('save-button')).toBeDisabled();
			cleanup();

			await mountOpenChart();
			expect(screen.getByTestId('save-button')).toBeEnabled();
		});

		it('does not save on a plain S key', async () => {
			await mountOpenChart();
			editorSession.markUnsaved();

			await fireEvent.keyDown(window, { key: 's' });

			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();
		});

		it('ignores Ctrl+S when no chart is open', async () => {
			render(DesktopEditor);
			const save = vi.spyOn(editorSession, 'save');
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(save).not.toHaveBeenCalled();
			expect(errors).toEqual([]);
			save.mockRestore();
			unsubscribe();
		});
	});

	describe('save prompt', () => {
		let closeHandler: (() => Promise<boolean>) | null;

		// I5: with the REAL prompt open, the editor's destructive keyboard
		// paths — the Delete path's mutation target and the NoteManager's
		// capture-phase clipboard handler — do nothing, and focus never
		// leaves the dialog.
		it('Delete and Ctrl+X with notes selected mutate nothing while the real prompt is open', async () => {
			const selector = await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();

			// The real clipboard handler, registered on the document exactly
			// like the Editor scene does at boot, with a selected note.
			const noteManager = new NoteManager({
				add: {
					rectangle: vi.fn(() => ({
						destroy: vi.fn(),
						setStrokeStyle: vi.fn(),
						setVisible: vi.fn()
					}))
				},
				game: { canvas: null }
			} as never);
			noteManager.initialize();
			const cutSpy = vi.spyOn(noteManager, 'cutSelectedNotes');
			const deleteSpy = vi.spyOn(noteManager, 'deleteSelectedNotes');
			noteManager.selectedNotes.add('0:11:0');

			try {
				const prompt = await screen.findByTestId('save-prompt');
				const focusInPrompt = () =>
					prompt.contains(document.activeElement) || document.activeElement === prompt;
				expect(focusInPrompt()).toBe(true);

				await fireEvent.keyDown(document, { key: 'Delete' });
				await fireEvent.keyDown(document, { key: 'x', ctrlKey: true });

				expect(cutSpy).not.toHaveBeenCalled();
				expect(deleteSpy).not.toHaveBeenCalled();
				expect(noteManager.selectedNotes.has('0:11:0')).toBe(true);

				// Tab stays inside the dialog — the editor behind it never gets
				// keyboard reach while the prompt owns interaction.
				await fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
				expect(focusInPrompt()).toBe(true);
			} finally {
				noteManager.destroy();
			}
		});

		const mountUnsavedChart = async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			mockDesktopHost.writeFile.mockResolvedValue({ kind: 'written' });
			closeHandler = null;
			mockDesktopHost.onWindowCloseRequested.mockImplementation(async (handler) => {
				closeHandler = handler;
				return () => {};
			});
			mockDesktopHost.destroyWindow.mockResolvedValue(undefined);
			render(DesktopEditor);
			const selector = await screen.findByRole('combobox');
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
			completeEditorImport();
			editorSession.markUnsaved();
			return selector;
		};

		// Back / difficulty switch / window close share the one prompt.
		const triggers = {
			back: async () => {
				await fireEvent.click(screen.getByRole('button', { name: 'Back to library' }));
			},
			difficulty: async (selector: HTMLElement) => {
				await fireEvent.change(selector, { target: { value: 'adv.dtx' } });
			},
			close: async () => {
				if (!closeHandler) throw new Error('no close handler registered');
				await closeHandler();
			}
		} as const;

		// Tests here start from a real editor route so leave/no-leave is
		// observable in the hash; clear it so nothing leaks between tests.
		afterEach(() => {
			window.location.hash = '';
		});

		it('opens the shared prompt with the mockup wording and button order from every trigger', async () => {
			const selector = await mountUnsavedChart();

			for (const trigger of Object.values(triggers)) {
				await trigger(
					trigger === triggers.difficulty ? await screen.findByRole('combobox') : selector
				);
				const prompt = await screen.findByTestId('save-prompt');
				expect(prompt).toHaveAttribute('aria-modal', 'true');
				expect(screen.getByText('Save changes to EXT?')).toBeInTheDocument();

				// Mockup `.df` order: Don't save left; Cancel, Save right.
				const dontSave = screen.getByTestId('save-prompt-dont-save');
				const cancel = screen.getByTestId('save-prompt-cancel');
				const save = screen.getByTestId('save-prompt-save');
				expect(dontSave.textContent).toBe("Don't save");
				expect(
					dontSave.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING
				).toBeTruthy();
				expect(
					cancel.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING
				).toBeTruthy();
				expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();

				// Leave everything as it was before the next trigger.
				await fireEvent.click(screen.getByTestId('save-prompt-cancel'));
				await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
				expect(window.location.hash).toBe('');
				expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
				expect(mockDesktopHost.destroyWindow).not.toHaveBeenCalled();
				// The picker went back to the current chart.
				expect(selector).toHaveValue('ext.dtx');
				expect(get(editorSession.state).current).toBe('ext.dtx');
			}
		});

		it.each([
			['back', () => triggers.back()],
			[
				'difficulty',
				async () => {
					const selector = await screen.findByRole('combobox');
					await triggers.difficulty(selector);
				}
			],
			['close', () => triggers.close()]
		])('choosing Save saves and then leaves via %s', async (_trigger, fire) => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await fire();

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));

			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalled());
			const [path] = mockDesktopHost.writeFile.mock.calls[0];
			expect(path).toBe('/songs/ext.dtx');
			expect(get(editorSession.state).hasUnsavedChanges).toBe(false);
			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			if (_trigger === 'back') {
				expect(window.location.hash).toBe('');
			} else if (_trigger === 'difficulty') {
				expect(vi.mocked(editorSession.switchDifficulty)).toHaveBeenCalledWith('adv.dtx');
				await waitFor(() => expect(get(editorSession.state).current).toBe('adv.dtx'));
			} else {
				expect(mockDesktopHost.destroyWindow).toHaveBeenCalledTimes(1);
			}
		});

		it.each([
			['back', () => triggers.back()],
			[
				'difficulty',
				async () => {
					const selector = await screen.findByRole('combobox');
					await triggers.difficulty(selector);
				}
			],
			['close', () => triggers.close()]
		])("choosing Don't save leaves via %s without writing", async (_trigger, fire) => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await fire();

			await fireEvent.click(await screen.findByTestId('save-prompt-dont-save'));

			expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();
			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			if (_trigger === 'back') {
				expect(window.location.hash).toBe('');
			} else if (_trigger === 'difficulty') {
				expect(vi.mocked(editorSession.switchDifficulty)).toHaveBeenCalledWith('adv.dtx');
			} else {
				expect(mockDesktopHost.destroyWindow).toHaveBeenCalledTimes(1);
			}
		});

		it.each([
			['back', () => triggers.back()],
			[
				'difficulty',
				async () => {
					const selector = await screen.findByRole('combobox');
					await triggers.difficulty(selector);
				}
			],
			['close', () => triggers.close()]
		])('choosing Cancel via %s leaves everything as it was', async (_trigger, fire) => {
			const selector = await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await fire();

			await fireEvent.click(await screen.findByTestId('save-prompt-cancel'));

			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();
			// Cancel never navigates: the editor route is unchanged.
			expect(window.location.hash).toBe('#editor/ext');
			expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
			expect(mockDesktopHost.destroyWindow).not.toHaveBeenCalled();
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);
			expect(selector).toHaveValue('ext.dtx');
		});

		// I6: history-driven departures arrive as hash changes through the
		// shell; the editor's guard turns one into the shared prompt.
		it('a hash-driven departure raises the prompt; Cancel keeps everything', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			window.location.hash = '#editor/ext';
			await mountUnsavedChart();

			expect(requestEditorHashNavigation('#editor/adv')).toBe(false);

			const prompt = await screen.findByTestId('save-prompt');
			expect(screen.getByText('Save changes to EXT?')).toBeInTheDocument();
			expect(window.location.hash).toBe('#editor/ext');

			await fireEvent.click(screen.getByTestId('save-prompt-cancel'));
			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();
			expect(window.location.hash).toBe('#editor/ext');
			expect(get(editorSession.state).current).toBe('ext.dtx');
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);
		});

		it('a clean editor lets a hash-driven departure through', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			await mountUnsavedChart();
			// Save the chart through the button: the session reads clean.
			await fireEvent.click(screen.getByTestId('save-button'));
			await waitFor(() => expect(get(editorSession.state).hasUnsavedChanges).toBe(false));

			expect(requestEditorHashNavigation('')).toBe(true);
			expect(screen.queryByTestId('save-prompt')).toBeNull();
		});

		it('after the prompt saves, the hash-driven destination takes over', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			window.location.hash = '#editor/ext';
			await mountUnsavedChart();

			expect(requestEditorHashNavigation('#editor/adv')).toBe(false);
			await screen.findByTestId('save-prompt');

			await fireEvent.click(screen.getByTestId('save-prompt-save'));
			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalled());
			await waitFor(() => expect(window.location.hash).toBe('#editor/adv'));
		});

		it('closes the prompt and restores the picker on Escape', async () => {
			const selector = await mountUnsavedChart();
			await triggers.difficulty(selector);

			const prompt = await screen.findByTestId('save-prompt');
			await waitFor(() => expect(prompt).toHaveFocus());
			await fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });

			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			expect(selector).toHaveValue('ext.dtx');
			expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
		});

		it('closes the prompt and restores the picker via the close button', async () => {
			const selector = await mountUnsavedChart();
			await triggers.difficulty(selector);

			await fireEvent.click(await screen.findByLabelText('Close modal'));

			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			expect(selector).toHaveValue('ext.dtx');
		});

		it('does not open the prompt when there is nothing to save', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			render(DesktopEditor);
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));

			await fireEvent.click(screen.getByRole('button', { name: 'Back to library' }));

			expect(screen.queryByTestId('save-prompt')).toBeNull();
			expect(window.location.hash).toBe('');
		});

		it('keeps the prompt open when an edit lands while the prompted save runs', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			let releaseWrite!: (value: { kind: 'written' }) => void;
			mockDesktopHost.writeFile.mockImplementationOnce(
				() =>
					new Promise<{ kind: 'written' }>((resolve) => {
						releaseWrite = resolve;
					})
			);

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));

			// The write is in flight; the save started before the edit.
			editorSession.markUnsaved();
			releaseWrite({ kind: 'written' });

			// The leave decision runs after the save settles — wait for it.
			await waitFor(() => expect(screen.getByTestId('save-prompt-save')).toBeEnabled());
			// The chart has newer edits: the app stays and the prompt stays.
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(window.location.hash).toBe('#editor/ext');
		});

		it('waits for a coalesced follow-up save before leaving', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			let releaseFirst!: (value: { kind: 'written' }) => void;
			let releaseFollowUp!: (value: { kind: 'written' }) => void;
			mockDesktopHost.writeFile
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseFirst = resolve;
						})
				)
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseFollowUp = resolve;
						})
				);

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));

			// A Save pressed while the prompted save runs coalesces into one
			// follow-up whose promise is the newest.
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });

			releaseFirst({ kind: 'written' });
			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalledTimes(2));
			// The follow-up's write is still in flight: no leave yet.
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(screen.getByTestId('save-prompt-save')).toBeDisabled();
			expect(window.location.hash).toBe('#editor/ext');

			releaseFollowUp({ kind: 'written' });

			// Only after the last requested write settles does the app leave.
			await waitFor(() => expect(window.location.hash).toBe(''));
			expect(screen.queryByTestId('save-prompt')).toBeNull();
		});

		it('keeps the prompt open while a save pressed during the awaited follow-up is still pending', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			let releaseFirst!: (value: { kind: 'written' }) => void;
			let releaseSecond!: (value: { kind: 'written' }) => void;
			let releaseThird!: (value: { kind: 'written' }) => void;
			mockDesktopHost.writeFile
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseFirst = resolve;
						})
				)
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseSecond = resolve;
						})
				)
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseThird = resolve;
						})
				);

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));
			// First follow-up: a Ctrl/Cmd+S while the prompted save runs.
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });

			releaseFirst({ kind: 'written' });
			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalledTimes(2));

			// Second follow-up: another Ctrl/Cmd+S while the awaited follow-up's
			// write is still held; after the second settles it runs as the third.
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });

			releaseSecond({ kind: 'written' });
			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalledTimes(3));

			// The third write is still in flight: the app must NOT have left.
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(screen.getByTestId('save-prompt-save')).toBeDisabled();
			expect(window.location.hash).toBe('#editor/ext');

			releaseThird({ kind: 'written' });

			// Only after the newest save settles does the app leave.
			await waitFor(() => expect(window.location.hash).toBe(''));
			expect(screen.queryByTestId('save-prompt')).toBeNull();
		});

		it('stays open when the newest save fails even though an earlier one succeeded', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			let releaseFirst!: (value: { kind: 'written' }) => void;
			mockDesktopHost.writeFile
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseFirst = resolve;
						})
				)
				.mockRejectedValueOnce(new Error('disk full'));
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));
			// The prompt's own save succeeds; a Ctrl/Cmd+S during it coalesces
			// into a follow-up that fails.
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			releaseFirst({ kind: 'written' });

			await waitFor(() => expect(errors).toHaveLength(1));
			expect(errors[0]).toContain('disk full');
			// The leave decision finishes only after the newest (rejected)
			// attempt settles — wait for it before asserting the outcome.
			await waitFor(() => expect(screen.getByTestId('save-prompt-save')).toBeEnabled());
			// The earlier success left the chart clean, but the newest attempt's
			// rejection keeps the prompt open and the route unchanged.
			expect(get(editorSession.state).hasUnsavedChanges).toBe(false);
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(window.location.hash).toBe('#editor/ext');
			unsubscribe();
		});

		it('does not dismiss the prompt via Escape, close button or backdrop while saving', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			let releaseWrite!: (value: { kind: 'written' }) => void;
			mockDesktopHost.writeFile.mockImplementationOnce(
				() =>
					new Promise<{ kind: 'written' }>((resolve) => {
						releaseWrite = resolve;
					})
			);

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));
			const prompt = await screen.findByTestId('save-prompt');
			await fireEvent.keyDown(prompt, { key: 'Escape' });
			await fireEvent.click(screen.getByLabelText('Close modal'));
			await fireEvent.click(prompt, { target: prompt, currentTarget: prompt });

			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(screen.getByTestId('save-prompt-save')).toBeDisabled();

			releaseWrite({ kind: 'written' });
			await waitFor(() => expect(window.location.hash).toBe(''));
			expect(screen.queryByTestId('save-prompt')).toBeNull();
		});

		it('keeps the window open when close arrives during a coalesced follow-up save', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			let releaseFirst!: (value: { kind: 'written' }) => void;
			const followUp = createDeferred<{ kind: 'written' }>();
			mockDesktopHost.writeFile
				.mockImplementationOnce(
					() =>
						new Promise<{ kind: 'written' }>((resolve) => {
							releaseFirst = resolve;
						})
				)
				.mockImplementationOnce(() => followUp.promise);
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			releaseFirst({ kind: 'written' });
			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalledTimes(2));

			// Save #1 left the chart clean while the follow-up is still in
			// flight: close must be refused instead of tearing down mid-save.
			expect(get(editorSession.state).hasUnsavedChanges).toBe(false);
			await expect(closeHandler!()).resolves.toBe(false);
			expect(mockDesktopHost.destroyWindow).not.toHaveBeenCalled();

			followUp.reject(new Error('disk full'));
			await waitFor(() => expect(errors).toHaveLength(1));
			await waitFor(() => expect(screen.getByTestId('save-prompt-save')).toBeEnabled());
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(mockDesktopHost.destroyWindow).not.toHaveBeenCalled();
			unsubscribe();
		});

		it('prompts on close for an edit still being typed', async () => {
			await mountUnsavedChart();
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			await waitFor(() => expect(get(editorSession.state).hasUnsavedChanges).toBe(false));
			const field = focusPendingField();

			await expect(closeHandler!()).resolves.toBe(false);

			expect(await screen.findByTestId('save-prompt')).toBeInTheDocument();
			field.remove();
		});

		it('prompts on history navigation for an edit still being typed', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			await mountUnsavedChart();
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			await waitFor(() => expect(get(editorSession.state).hasUnsavedChanges).toBe(false));
			const field = focusPendingField();

			expect(requestEditorHashNavigation('#editor/adv')).toBe(false);

			expect(await screen.findByTestId('save-prompt')).toBeInTheDocument();
			field.remove();
		});

		it('explains why a blank chart cannot be saved instead of offering Save', async () => {
			render(DesktopEditor);
			editorSession.markUnsaved();
			await triggers.back();

			const prompt = await screen.findByTestId('save-prompt');
			expect(prompt).toHaveTextContent('no .dtx file');
			expect(screen.queryByTestId('save-prompt-save')).toBeNull();
			expect(screen.getByTestId('save-prompt-dont-save')).toBeEnabled();
			expect(screen.getByTestId('save-prompt-cancel')).toBeEnabled();

			const save = vi.spyOn(editorSession, 'save');
			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(save).not.toHaveBeenCalled();
			save.mockRestore();
		});

		it('routes the first shortcut save in the open prompt through the prompt', async () => {
			await mountUnsavedChart();
			await triggers.close();
			await screen.findByTestId('save-prompt');
			const write = createDeferred<{ kind: 'written' }>();
			mockDesktopHost.writeFile.mockImplementationOnce(() => write.promise);

			await fireEvent.keyDown(window, { key: 's', ctrlKey: true });

			await waitFor(() => expect(screen.getByTestId('save-prompt-dont-save')).toBeDisabled());
			expect(screen.getByTestId('save-prompt-save')).toBeDisabled();
			await fireEvent.click(screen.getByTestId('save-prompt-dont-save'));
			expect(mockDesktopHost.destroyWindow).not.toHaveBeenCalled();

			write.resolve({ kind: 'written' });
			await waitFor(() => expect(mockDesktopHost.destroyWindow).toHaveBeenCalledTimes(1));
			expect(screen.queryByTestId('save-prompt')).toBeNull();
		});

		it('a hash-driven departure raises the prompt; Cancel keeps everything', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			window.location.hash = '#editor/ext';
			await mountUnsavedChart();

			expect(requestEditorHashNavigation('#editor/adv')).toBe(false);

			const prompt = await screen.findByTestId('save-prompt');
			expect(screen.getByText('Save changes to EXT?')).toBeInTheDocument();
			expect(window.location.hash).toBe('#editor/ext');

			await fireEvent.click(screen.getByTestId('save-prompt-cancel'));
			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();
			expect(window.location.hash).toBe('#editor/ext');
			expect(get(editorSession.state).current).toBe('ext.dtx');
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);
		});

		it('a clean editor lets a hash-driven departure through', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			await mountUnsavedChart();
			// Save the chart through the button: the session reads clean.
			await fireEvent.click(screen.getByTestId('save-button'));
			await waitFor(() => expect(get(editorSession.state).hasUnsavedChanges).toBe(false));

			expect(requestEditorHashNavigation('')).toBe(true);
			expect(screen.queryByTestId('save-prompt')).toBeNull();
		});

		it('after the prompt saves, the hash-driven destination takes over', async () => {
			const { requestEditorHashNavigation } = await import('../services/editorLeaveGuard');
			window.location.hash = '#editor/ext';
			await mountUnsavedChart();

			expect(requestEditorHashNavigation('#editor/adv')).toBe(false);
			await screen.findByTestId('save-prompt');

			await fireEvent.click(screen.getByTestId('save-prompt-save'));
			await waitFor(() => expect(mockDesktopHost.writeFile).toHaveBeenCalled());
			await waitFor(() => expect(window.location.hash).toBe('#editor/adv'));
		});

		it('returns the picker to the current chart when a close supersedes a difficulty prompt', async () => {
			const selector = await mountUnsavedChart();
			await triggers.difficulty(selector);
			await screen.findByTestId('save-prompt');

			// A window close requested while the difficulty prompt is open
			// supersedes the attempted switch.
			await triggers.close();

			await fireEvent.click(await screen.findByTestId('save-prompt-cancel'));

			await waitFor(() => expect(screen.queryByTestId('save-prompt')).toBeNull());
			// Whatever superseded what: Cancel goes back to the current chart.
			expect(selector).toHaveValue('ext.dtx');
			expect(vi.mocked(editorSession.switchDifficulty)).not.toHaveBeenCalled();
		});

		it('does not prevent the close when the chart is clean', async () => {
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			render(DesktopEditor);
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));

			const registeredCloseHandler =
				mockDesktopHost.onWindowCloseRequested.mock.calls.at(-1)?.[0];
			expect(registeredCloseHandler).toBeTypeOf('function');
			await expect(registeredCloseHandler!()).resolves.toBe(true);
		});

		it('shows a save failure as one notification and keeps the prompt open', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			mockDesktopHost.writeFile.mockRejectedValue(new Error('disk full'));
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));

			await waitFor(() => expect(errors).toHaveLength(1));
			expect(errors[0]).toContain('disk full');
			// The leave decision finishes after the rejected save settles — wait
			// for it before asserting the prompt/route outcome.
			await waitFor(() => expect(screen.getByTestId('save-prompt-save')).toBeEnabled());
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(get(editorSession.state).hasUnsavedChanges).toBe(true);
			// The route is unchanged too.
			expect(window.location.hash).toBe('#editor/ext');
			unsubscribe();
		});

		it('refuses the save with one notification when the song folder is missing on disk', async () => {
			await mountUnsavedChart();
			window.location.hash = '#editor/ext';
			await triggers.back();
			mockDesktopHost.pathExists.mockResolvedValue({ exists: false, error: 'not-found' });
			const errors: string[] = [];
			const unsubscribe = toastStore.subscribe((toasts) => {
				errors.length = 0;
				errors.push(
					...toasts.filter((toast) => toast.kind === 'error').map((t) => t.message)
				);
			});

			await fireEvent.click(await screen.findByTestId('save-prompt-save'));

			await waitFor(() => expect(errors).toHaveLength(1));
			expect(errors[0]).toContain('Song folder is missing');
			expect(mockDesktopHost.writeFile).not.toHaveBeenCalled();
			// The guard keeps the prompt open and the route unchanged.
			await waitFor(() => expect(screen.getByTestId('save-prompt-save')).toBeEnabled());
			expect(screen.getByTestId('save-prompt')).toBeInTheDocument();
			expect(window.location.hash).toBe('#editor/ext');
			unsubscribe();
		});

		it('unregisters the close handler on unmount', async () => {
			const unlisten = vi.fn();
			workspaceStore.setPath('/songs');
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			mockDesktopHost.onWindowCloseRequested.mockResolvedValue(unlisten);

			const { unmount } = render(DesktopEditor);
			await waitFor(() => expect(mockDesktopHost.onWindowCloseRequested).toHaveBeenCalled());
			unmount();

			expect(unlisten).toHaveBeenCalledTimes(1);
		});
	});

	describe('loadChartFromPath error handling', () => {
		it('surfaces error when listFiles returns an error', async () => {
			workspaceStore.setPath('/test/workspace');
			mockDesktopHost.listFiles.mockResolvedValue({ files: [], error: 'access-denied' });

			render(DesktopEditor);

			await waitFor(() => {
				expect(screen.getByText(/Could not load chart files/)).toBeInTheDocument();
			});
		});

		it('catches errors from listFiles rejection gracefully', async () => {
			workspaceStore.setPath('/test/workspace');
			const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
			mockDesktopHost.listFiles.mockRejectedValue(new Error('network failure'));

			render(DesktopEditor);

			await waitFor(() => {
				expect(consoleError).toHaveBeenCalledWith(
					'Error loading chart from path:',
					expect.any(Error)
				);
			});
			consoleError.mockRestore();
		});
	});

	describe('App editor routing', () => {
		afterEach(() => {
			window.location.hash = '';
		});

		it('loads the destination song folder when the route parameter changes', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue(null);
			vi.mocked(editorMappingStore.getFolderPath).mockImplementation((id) =>
				id === 'foo' ? '/songs/foo' : '/songs/bar'
			);
			mockDesktopHost.listFiles.mockImplementation(async (path: string) => ({
				files: [{ fileName: path.endsWith('/bar') ? 'adv.dtx' : 'ext.dtx' }],
				error: null
			}));
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'text',
				error: null,
				content: dtxText
			});
			window.location.hash = '#editor/foo';

			render(App);

			await waitFor(() =>
				expect(mockDesktopHost.listFiles).toHaveBeenCalledWith('/songs/foo')
			);
			await waitFor(() => expect(get(editorSession.state).current).toBe('ext.dtx'));
			completeEditorImport();
			editorSession.markUnsaved();

			window.location.hash = '#editor/bar';

			const prompt = await screen.findByTestId('save-prompt');
			expect(window.location.hash).toBe('#editor/foo');
			await fireEvent.click(within(prompt).getByTestId('save-prompt-save'));

			await waitFor(() =>
				expect(mockDesktopHost.listFiles).toHaveBeenCalledWith('/songs/bar')
			);
			await waitFor(() => expect(get(editorSession.state).current).toBe('adv.dtx'));
			expect(window.location.hash).toBe('#editor/bar');
		});
	});
});
