import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';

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
		STOP_PREVIEW: 'stop-preview',
		START_PREVIEW: 'start-preview',
		CELL_HEIGHT_UPDATE: 'cell-height-update'
	},
	Editor: class {
		static key = 'Editor';
	},
	Preloader: { key: 'Preloader' }
}));

vi.mock('@dtx/common/components', () => ({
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
	listFiles: vi.fn()
}));

vi.mock('../services/desktopHost', () => ({
	desktopHost: mockDesktopHost
}));

const mockStore = vi.hoisted(() => ({
	currentSimfileID: { set: vi.fn() },
	currentDifficulty: { set: vi.fn() },
	currentDtxFile: {
		set: vi.fn(),
		subscribe: vi.fn((cb: (v: unknown) => void) => {
			cb(null);
			return () => {};
		})
	},
	editorNotes: { set: vi.fn() },
	currentSoundChip: { set: vi.fn() },
	measureCount: {
		set: vi.fn(),
		subscribe: vi.fn((cb: (v: unknown) => void) => {
			cb(10);
			return () => {};
		})
	},
	currentSimfile: { set: vi.fn() },
	isPreviewing: {
		set: vi.fn(),
		subscribe: vi.fn((cb: (v: unknown) => void) => {
			cb(false);
			return () => {};
		})
	}
}));

vi.mock('@dtx/common', async (importOriginal) => ({
	...(await importOriginal<typeof import('@dtx/common')>()),
	store: mockStore
}));

vi.mock('../stores/editorMappingStore', () => ({
	editorMappingStore: {
		getSongMetadata: vi.fn(),
		getFolderPath: vi.fn()
	}
}));

import DesktopEditor from './DesktopEditor.svelte';
import { __resetPendingTeardownForTests } from './DesktopEditor.svelte';
import { editorMappingStore } from '../stores/editorMappingStore';
import { workspaceStore } from '../stores/workspaceStore';
import Phaser from 'phaser';
import { getFileProvider } from '@dtx/common';

const createDeferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((promiseResolve) => {
		resolve = promiseResolve;
	});

	return { promise, resolve };
};

const editorLoaded = async () => {
	await waitFor(() => expect(Phaser.Game).toHaveBeenCalled());
	mockEventBus.emit('editor-loaded', { setDirty: vi.fn() });
};

const imports = () => mockEventBus.emit.mock.calls.filter(([type]) => type === 'note-import');

describe('DesktopEditor', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockEventBus._reset();
		mockPhaserState.isDestroying = false;
		mockPhaserState.successfulGames = 0;
		__resetPendingTeardownForTests();
		mockPhaserGame.destroy.mockImplementation(() => {
			mockPhaserState.isDestroying = true;
			setTimeout(() => {
				mockPhaserState.isDestroying = false;
				// Simulate Phaser's DESTROY event firing after async teardown.
				const cb = mockPhaserGame._takeDestroyCallback();
				if (cb) cb();
			}, 0);
		});
		mockDesktopHost.readFile.mockResolvedValue({ error: 'not found', content: '' });
		mockDesktopHost.listFiles.mockResolvedValue({ files: [], error: null });
		workspaceStore.reset();
		vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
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

	it('registers a validation error event listener on mount', () => {
		render(DesktopEditor);
		expect(mockEventBus.on).toHaveBeenCalledWith('validation-error', expect.any(Function));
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

	it('removes the validation error listener on destroy', () => {
		const { unmount } = render(DesktopEditor);
		unmount();
		expect(mockEventBus.off).toHaveBeenCalledWith('validation-error', expect.any(Function));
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

	describe('loadFromSimFileId', () => {
		it('imports the displayed file once at editor readiness and waits for its redraw before Play', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/song',
				songName: 'Song'
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'Real.DTX' }]
			});
			mockDesktopHost.readFile.mockImplementation(async (path: string) => ({
				kind: 'text',
				error: null,
				content: path.endsWith('Real.DTX')
					? '#BPM:150\n#BPMAA:180\n#WAV01:song.ogg\n#WAV02:snare.wav\n#00001:01\n#00212:0002\n#00208:AA'
					: '#TITLE:Other'
			}));

			render(DesktopEditor, { props: { simFileId: 'song' } });
			await waitFor(() => expect(Phaser.Game).toHaveBeenCalled());
			const play = screen.getByRole('button', { name: 'Play preview' });
			expect(screen.getByRole('combobox')).toHaveValue('Real.DTX');
			expect(play).toBeDisabled();
			expect(imports()).toHaveLength(0);
			await editorLoaded();
			expect(imports()).toHaveLength(1);
			expect(imports()[0][1]).toMatchObject([
				{ laneID: '01', measure: 0, notes: [{ noteID: '01', position: 0 }] },
				{ laneID: '12', measure: 2, notes: [{ noteID: '02', position: 0.5 }] },
				{ laneID: '08', measure: 2, notes: [{ noteID: 'AA', position: 0 }] }
			]);
			expect(imports()[0][2]).toMatchObject({ AA: 180 });
			expect(mockStore.currentSoundChip.set).toHaveBeenLastCalledWith([
				expect.objectContaining({ fileName: 'song.ogg' }),
				expect.objectContaining({ fileName: 'snare.wav' })
			]);
			expect(play).toBeDisabled();
			await editorLoaded();
			await waitFor(() => expect(play).toBeEnabled());
			expect(imports()).toHaveLength(1);
		});

		it('resolves local samples with their original case and #PATH_WAV relative to the song', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/library/Song',
				songName: 'Song'
			});
			mockDesktopHost.listFiles.mockResolvedValue({ files: [{ fileName: 'basic.dtx' }] });
			mockDesktopHost.readFile.mockImplementation(async (path: string) => {
				if (path.endsWith('basic.dtx')) {
					return {
						kind: 'text',
						error: null,
						content: '#BPM:120\n#PATH_WAV: Audio\\\n#WAV01: BGM.ogg\n#00001:01'
					};
				}
				if (path === '/library/Song/Audio/BGM.ogg') {
					return { kind: 'binary', error: null, content: new Uint8Array([1, 2, 3]) };
				}
				return { kind: 'error', error: 'not found' };
			});
			render(DesktopEditor, { props: { simFileId: 'song' } });
			await editorLoaded();
			const [bgm] = mockStore.currentSoundChip.set.mock.lastCall![0];
			const file = await getFileProvider().getFile(null, bgm.fileName);
			expect(file?.size).toBe(3);
		});

		it('loads an arbitrary DTX filename in the workspace without a song mapping', async () => {
			workspaceStore.setPath('/workspace');
			mockDesktopHost.listFiles.mockResolvedValue({ files: [{ fileName: 'Song 9.dtx' }] });
			mockDesktopHost.readFile.mockImplementation(async (path: string) =>
				path === '/workspace/Song 9.dtx'
					? { kind: 'text', error: null, content: '#BPM:135\n#00113:02' }
					: { kind: 'error', error: 'not found' }
			);
			render(DesktopEditor);
			await editorLoaded();
			expect(imports()[0]?.[1]).toMatchObject([{ laneID: '13', measure: 1 }]);
			expect(mockStore.currentDifficulty.set).toHaveBeenLastCalledWith('Song 9');
		});

		it('loads SET.def and DTX files from the mapped folder path', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/test-song',
				songName: 'Test Song'
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.includes('SET.def')) {
					return { kind: 'text', error: null, content: '#TITLE Test Song' };
				}
				if (filePath.endsWith('.dtx')) {
					return {
						kind: 'text',
						error: null,
						content: '#TITLE Test Song\n#ARTIST Artist'
					};
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'mas.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'test-song-42' } });
			await editorLoaded();

			await waitFor(() => {
				expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/test-song/SET.def');
			});
			await waitFor(() => {
				expect(mockEventBus.emit).toHaveBeenCalledWith(
					'note-import',
					expect.any(Array),
					expect.any(Object)
				);
			});
		});

		it('reads SET.def and derives fallback song name from Windows backslash folder paths', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: 'C:\\songs\\win-song',
				songName: ''
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('SET.def')) {
					return { kind: 'text', error: null, content: '#TITLE Win Song' };
				}
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: '#TITLE Win Song' };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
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
					return { kind: 'text', error: null, content: '#TITLE ACDC' };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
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

		it('falls back to lowercase set.def when uppercase fails', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/test-song',
				songName: 'Test Song'
			});
			let setDefCallCount = 0;
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath === '/songs/test-song/SET.def') {
					setDefCallCount++;
					return { kind: 'error', error: 'not found', content: '' };
				}
				if (filePath === '/songs/test-song/set.def') {
					return { kind: 'text', error: null, content: '#TITLE Lowercase' };
				}
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: '#TITLE Test' };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({ files: [], error: null });

			render(DesktopEditor, { props: { simFileId: 'test-song-42' } });

			await waitFor(() => {
				expect(mockDesktopHost.readFile).toHaveBeenCalledWith('/songs/test-song/set.def');
			});
		});

		it('loads DTX files from a Uint8Array', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/binary',
				songName: 'Binary Song'
			});
			const dtxContent = new Uint8Array([0x23, 0x54, 0x49, 0x54, 0x4c, 0x45]); // "#TITLE"
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('.dtx')) {
					return { kind: 'binary', error: null, content: dtxContent };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'binary-song' } });
			await editorLoaded();

			await waitFor(() => {
				expect(mockEventBus.emit).toHaveBeenCalledWith(
					'note-import',
					expect.any(Array),
					expect.any(Object)
				);
			});
		});

		it('accepts ArrayBuffer binary content (distinct from Uint8Array) for DTX files', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/arraybuffer',
				songName: 'ArrayBuffer Song'
			});
			const buffer = new Uint8Array([0x23, 0x54, 0x49, 0x54, 0x4c, 0x45]).buffer;
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('.dtx')) {
					return { kind: 'binary', error: null, content: buffer };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'arraybuffer-song' } });
			await editorLoaded();

			await waitFor(() => {
				expect(mockEventBus.emit).toHaveBeenCalledWith(
					'note-import',
					expect.any(Array),
					expect.any(Object)
				);
			});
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
	});

	describe('switchChartDifficulty', () => {
		it.each(['a newer selection', 'unmount'])(
			'ignores stale chart reads after %s',
			async (reason) => {
				workspaceStore.setPath('/songs');
				const pending = createDeferred<{ kind: 'text'; content: string; error: null }>();
				mockDesktopHost.listFiles.mockResolvedValue({
					files: ['ext.dtx', 'adv.dtx', 'bas.dtx'].map((fileName) => ({ fileName }))
				});
				mockDesktopHost.readFile.mockImplementation(async (path: string) => {
					if (path.endsWith('adv.dtx')) return pending.promise;
					return { kind: 'text', error: null, content: '#BPM:120\n#00011:01' };
				});
				const { unmount } = render(DesktopEditor);
				await editorLoaded();
				await editorLoaded();
				const selector = screen.getByRole('combobox');
				await fireEvent.change(selector, { target: { value: 'adv.dtx' } });
				if (reason === 'unmount') {
					unmount();
				} else {
					await fireEvent.change(selector, { target: { value: 'bas.dtx' } });
					await waitFor(() =>
						expect(mockStore.currentDifficulty.set).toHaveBeenLastCalledWith('bas')
					);
					await editorLoaded();
				}
				pending.resolve({ kind: 'text', content: '#BPM:200\n#00013:02', error: null });
				await pending.promise;
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(mockStore.currentDifficulty.set).toHaveBeenLastCalledWith(
					reason === 'unmount' ? 'ext' : 'bas'
				);
				expect(imports()).toHaveLength(reason === 'unmount' ? 1 : 2);
			}
		);

		it('restores editor readiness when the imported chart fails validation', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/multi',
				songName: 'Multi Song'
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) =>
				filePath.endsWith('.dtx')
					? { kind: 'text', error: null, content: '#BPM:120\n#00011:01' }
					: { kind: 'error', error: 'not found', content: '' }
			);
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }]
			});

			render(DesktopEditor, { props: { simFileId: 'multi-song' } });
			await editorLoaded();
			await editorLoaded();
			const play = screen.getByRole('button', { name: 'Play preview' });
			await waitFor(() => expect(play).toBeEnabled());

			// Editor.handleNoteImport catches its own failure and emits
			// VALIDATION_ERROR without restarting, so EDITOR_LOADED never fires.
			mockEventBus.on('note-import', () => {
				mockEventBus.emit('validation-error', 'bad chart');
			});
			const selector = screen.getByRole('combobox');
			await fireEvent.change(selector, { target: { value: 'adv.dtx' } });

			await waitFor(() => expect(imports()).toHaveLength(2));
			await waitFor(() => expect(play).toBeEnabled());
		});

		it('switches difficulty and loads the new DTX file when selector changes', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/multi',
				songName: 'Multi Song'
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: '#TITLE Multi Song' };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'multi-song' } });
			await editorLoaded();
			await editorLoaded();

			// Wait for chart to load and difficulty selector to appear
			await waitFor(() => {
				expect(screen.queryByRole('combobox')).not.toBeNull();
			});

			const selector = screen.queryByRole('combobox');
			expect(selector).not.toBeNull();

			await fireEvent.change(selector!, { target: { value: 'adv.dtx' } });

			// Verify STOP_PREVIEW was emitted immediately
			expect(mockEventBus.emit).toHaveBeenCalledWith('stop-preview');

			expect(mockStore.isPreviewing.set).toHaveBeenLastCalledWith(false);
			await waitFor(() => expect(imports()).toHaveLength(2));
			expect(mockEventBus.emit).toHaveBeenCalledWith(
				'note-import',
				expect.any(Array),
				expect.any(Object)
			);
		});

		it('handles readFile error during difficulty switch', async () => {
			vi.mocked(editorMappingStore.getSongMetadata).mockReturnValue({
				folderPath: '/songs/multi',
				songName: 'Multi Song'
			});
			mockDesktopHost.readFile.mockImplementation(async (filePath: string) => {
				if (filePath.endsWith('.dtx')) {
					return { kind: 'text', error: null, content: '#TITLE Multi Song' };
				}
				return { kind: 'error', error: 'not found', content: '' };
			});
			mockDesktopHost.listFiles.mockResolvedValue({
				files: [{ fileName: 'ext.dtx' }, { fileName: 'adv.dtx' }],
				error: null
			});

			render(DesktopEditor, { props: { simFileId: 'multi-song' } });
			await editorLoaded();
			await editorLoaded();

			await waitFor(() => {
				expect(screen.queryByRole('combobox')).not.toBeNull();
			});

			// Make readFile return error for the difficulty switch
			mockDesktopHost.readFile.mockResolvedValue({
				kind: 'error',
				error: 'denied',
				content: ''
			});

			const selector = screen.getByRole('combobox');
			await fireEvent.change(selector, { target: { value: 'adv.dtx' } });

			await waitFor(() => {
				expect(screen.getByText(/denied/)).toBeInTheDocument();
				expect(selector).toHaveValue('ext.dtx');
			});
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
});
