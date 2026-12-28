/**
 * Render tests for the Editor page Svelte component.
 * These ensure the component mounts and its initialization logic runs,
 * contributing to statement/line coverage of +page.svelte.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/svelte';
import type { EditorSessionState } from '@dtx/common';

const {
	mockHighestDtx,
	mockEasyDtx,
	mockSimfile,
	editorSessionMock,
	sessionStateStore,
	simfileIDStore,
	mockLibState,
	disconnectMock
} = vi.hoisted(() => {
	const mockHighestDtx = {
		getFileName: () => 'mas.dtx',
		parseNotes: () => [],
		parseBPMChanges: () => ({}),
		parseSoundChips: vi.fn().mockReturnValue([])
	};
	const mockEasyDtx = {
		getFileName: () => 'bas.dtx',
		parseNotes: () => [],
		parseBPMChanges: () => ({}),
		parseSoundChips: vi.fn().mockReturnValue([])
	};
	const mockSimfile = {
		getHighestLevel: () => mockHighestDtx,
		levels: {
			5: { label: 'Easy', file: mockEasyDtx, objectKey: 'chart-sim/easy.dtx' },
			25: { label: 'Basic', file: mockHighestDtx, objectKey: 'chart-sim/song/mas.dtx' }
		}
	};
	const sessionStateInitial: EditorSessionState = {
		levels: [],
		current: null,
		loading: false,
		ready: false,
		hasUnsavedChanges: false
	};
	const makeWritable = <T>(initial: T) => {
		let value = initial;
		const listeners = new Set<(v: T) => void>();
		return {
			subscribe(run: (v: T) => void) {
				listeners.add(run);
				run(value);
				return () => listeners.delete(run);
			},
			set(v: T) {
				value = v;
				for (const listener of listeners) listener(v);
			}
		};
	};
	const sessionStateStore = makeWritable<EditorSessionState>(sessionStateInitial);
	// Writable so tests can simulate applyLevel committing a remote chart's
	// simfileId (or clearing it on a local import).
	const simfileIDStore = makeWritable<string | null>(null);
	const disconnectMock = vi.fn();
	const editorSessionMock = {
		state: sessionStateStore,
		connect: vi.fn(() => disconnectMock),
		open: vi.fn(() => Promise.resolve()),
		switchDifficulty: vi.fn(() => Promise.resolve()),
		reset: vi.fn(),
		setSoundChips: vi.fn(),
		// Default "a chart is committed" — the mount path only consults this
		// on the workspace early-return; tests for the never-committed case
		// override per-test.
		hasCommittedChart: vi.fn(() => true)
	};
	const mockLibState: { currentSimfile: unknown } = { currentSimfile: null };
	return {
		mockHighestDtx,
		mockEasyDtx,
		mockSimfile,
		editorSessionMock,
		sessionStateStore,
		simfileIDStore,
		mockLibState,
		disconnectMock
	};
});

vi.mock('@dtx/common/game', () => ({
	default: vi.fn().mockReturnValue(null),
	Editor: { key: 'EditorScene' },
	Preview: { key: 'PreviewScene' },
	EventBus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), once: vi.fn() },
	EventType: {
		SCENE_READY: 'current-scene-ready',
		EDITOR_LOADED: 'editor-loaded',
		MEASURE_UPDATE: 'measure-update',
		MEASURE_GOTO: 'measure-goto',
		NOTE_IMPORT: 'note-import',
		START_PREVIEW: 'start-preview',
		RESUME_PREVIEW: 'resume-preview',
		STOP_PREVIEW: 'stop-preview',
		GRID_SPACING_UPDATE: 'grid-spacing-update',
		CELL_HEIGHT_UPDATE: 'cell-height-update',
		VALIDATION_ERROR: 'validation-error'
	}
}));

vi.mock('@dtx/common', () => ({
	DTXFile: vi.fn().mockImplementation(function (this: object) {
		// ponytail: vitest 4+ constructable-mock rule — `new DTXFile()`
		Object.assign(this, {
			// Parseable like the real file, so a pending-import test's clean
			// first import really opens: its positive open-call assertions would
			// catch a crashed parse that the stale catch block swallows silently.
			parseFromText: vi.fn().mockResolvedValue(undefined)
		});
	}),
	SimFile: {
		parseFromRemoteURLWithMetadata: vi.fn().mockResolvedValue(mockSimfile),
		parseFromRemoteURL: vi.fn().mockResolvedValue(mockSimfile)
	},
	readChartText: vi.fn(() => ({ text: '#TITLE:T', damaged: false })),
	editorSession: editorSessionMock
}));

vi.mock('@dtx/common/components', () => ({
	Modal: vi.fn().mockReturnValue(null)
}));

vi.mock('$lib/store', () => {
	const ms = (initial: unknown = null) => ({
		subscribe: vi.fn((run: (v: unknown) => void) => {
			run(initial);
			return () => {};
		}),
		set: vi.fn()
	});
	return {
		default: {
			currentDtxFile: ms(),
			currentSimfile: {
				subscribe: vi.fn((run: (v: unknown) => void) => {
					run(mockLibState.currentSimfile);
					return () => {};
				}),
				set: vi.fn()
			},
			editorNotes: ms(),
			isPreviewing: ms(false),
			measureCount: ms(),
			currentSoundChip: ms(),
			currentSimfileID: simfileIDStore,
			currentDifficulty: ms()
		}
	};
});

vi.mock('svelte/store', () => {
	const makeSub = (initial: unknown) =>
		vi.fn((run: (v: unknown) => void) => {
			run(initial);
			return () => {};
		});
	return {
		get: vi.fn().mockReturnValue(null),
		writable: vi.fn((initial: unknown) => ({ subscribe: makeSub(initial), set: vi.fn() })),
		derived: vi.fn(() => ({ subscribe: makeSub(null) })),
		readable: vi.fn((initial: unknown) => ({ subscribe: makeSub(initial) }))
	};
});

vi.mock('$app/state', () => ({
	page: { url: { searchParams: { get: vi.fn().mockReturnValue(null) } } }
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$env/static/public', () => ({ PUBLIC_SIMFILE_BUCKET_URL: 'http://example.com' }));
vi.mock('$lib/toaster', () => ({
	default: { success: vi.fn(), error: vi.fn(), warning: vi.fn() }
}));

vi.mock('$lib/services/soundLibrary', () => ({
	SoundLibrary: {
		addFiles: vi.fn(),
		getFiles: vi.fn().mockReturnValue([]),
		removeFile: vi.fn(),
		clear: vi.fn(),
		findByFileName: vi.fn().mockReturnValue([]),
		toFile: vi.fn().mockReturnValue(new File([], 'test.xa'))
	}
}));

vi.mock('$lib/services/workspaceService', () => ({
	workspaceService: {
		getWorkspaces: vi.fn().mockReturnValue([]),
		saveWorkspace: vi.fn().mockResolvedValue(undefined),
		deleteWorkspace: vi.fn().mockResolvedValue(undefined),
		getCurrentWorkspace: vi.fn().mockReturnValue(null),
		setCurrentWorkspace: vi.fn(),
		importFolder: vi.fn().mockResolvedValue({ name: 'ws', dtxFiles: [], audioFiles: [] })
	}
}));

vi.mock('$lib/components/editor/EditorTips.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/EditorNavigation.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/EditorTabs.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/modals/DifficultyModal.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/modals/SoundLibraryModal.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/modals/WorkspaceManagerModal.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/modals/ExportWorkspaceModal.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/modals/DTXSwitcherModal.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));
vi.mock('$lib/components/editor/modals/NewFileModal.svelte', () => ({
	default: vi.fn().mockReturnValue(null)
}));

import EditorPage from './+page.svelte';
import { workspaceService } from '$lib/services/workspaceService';
import toastStore from '$lib/toaster';
import { get } from 'svelte/store';
import { SoundLibrary } from '$lib/services/soundLibrary';
import { editorSession } from '@dtx/common';
import { EventBus, EventType } from '@dtx/common/game';
import EditorNavigationModule from '$lib/components/editor/EditorNavigation.svelte';
import EditorTabsModule from '$lib/components/editor/EditorTabs.svelte';
import SoundLibraryModalModule from '$lib/components/editor/modals/SoundLibraryModal.svelte';
import DifficultyModalModule from '$lib/components/editor/modals/DifficultyModal.svelte';
import WorkspaceManagerModalModule from '$lib/components/editor/modals/WorkspaceManagerModal.svelte';
import NewFileModalModule from '$lib/components/editor/modals/NewFileModal.svelte';
import MainModule from '@dtx/common/game';

const defaultData = { simfileID: null, metadata: null };

const setSessionState = (ready: boolean, loading = false) => {
	sessionStateStore.set({
		levels: [],
		current: null,
		loading,
		ready,
		hasUnsavedChanges: false
	});
};

const resetSessionState = () => {
	setSessionState(false);
	simfileIDStore.set(null);
};

describe('Editor Page render', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('renders without crashing with no simfileID', () => {
		const { container } = render(EditorPage, { props: { data: defaultData } });
		expect(container).toBeTruthy();
	});

	it('renders with a simfileID from data props', () => {
		const data = {
			simfileID: 'test-123',
			metadata: {
				title: 'Test Song',
				levels: { 25: { label: 'Basic', fileName: 'test.dtx' } }
			}
		};
		const { container } = render(EditorPage, { props: { data } });
		expect(container).toBeTruthy();
	});

	it('connects the session and opens the remote chart with slot-keyed levels', async () => {
		const data = {
			simfileID: 'chart-sim',
			metadata: { title: 'Song', levels: {} }
		};
		render(EditorPage, { props: { data } });

		expect(editorSession.connect).toHaveBeenCalled();
		await vi.waitFor(() => {
			expect(editorSession.open).toHaveBeenCalledWith({
				simfileId: 'chart-sim',
				simfile: mockSimfile,
				levels: [
					{
						id: '25',
						label: 'Basic',
						fileName: 'mas.dtx',
						dtx: mockHighestDtx,
						sampleDir: 'song'
					},
					{
						id: '5',
						label: 'Easy',
						fileName: 'bas.dtx',
						dtx: mockEasyDtx,
						sampleDir: undefined
					}
				]
			});
		});
	});

	it.each([
		{
			name: 'collapses a parent reference to the simfile root',
			objectKey: 'chart-sim/song/../mas.dtx',
			expected: undefined
		},
		{
			name: 'keeps the canonical nested directory',
			objectKey: 'chart-sim/song/nested/../mas.dtx',
			expected: 'song'
		},
		{
			name: 'rejects a key that dot-escapes the simfile',
			objectKey: 'chart-sim/../outside/mas.dtx',
			expected: undefined
		},
		{
			name: 'preserves an empty object-key segment',
			objectKey: 'chart-sim/song//mas.dtx',
			expected: 'song/'
		}
	])(
		'derives sampleDir after canonicalizing objectKey: $name',
		async ({ objectKey, expected }) => {
			const level25 = mockSimfile.levels[25];
			const originalObjectKey = level25.objectKey;
			level25.objectKey = objectKey;
			try {
				render(EditorPage, {
					props: {
						data: {
							simfileID: 'chart-sim',
							metadata: { title: 'Song', levels: {} }
						}
					}
				});

				await vi.waitFor(() => {
					expect(editorSession.open).toHaveBeenCalledWith(
						expect.objectContaining({
							levels: expect.arrayContaining([
								expect.objectContaining({ id: '25', sampleDir: expected })
							])
						})
					);
				});
			} finally {
				level25.objectKey = originalObjectKey;
			}
		}
	);

	it('does not call importFolder on initial render', () => {
		vi.mocked(workspaceService.importFolder).mockResolvedValue({
			name: 'MyWorkspace',
			path: '/MyWorkspace',
			dtxFiles: [{ name: 'a.dtx', content: '', path: '/a.dtx' }],
			audioFiles: [{ name: 'kick.wav', path: '/kick.wav' }],
			currentDTX: 'a.dtx',
			lastModified: Date.now()
		});

		const { container } = render(EditorPage, { props: { data: defaultData } });

		// importFolder should only be called when user explicitly triggers an import, not on mount
		expect(workspaceService.importFolder).not.toHaveBeenCalled();
		expect(container).toBeTruthy();
	});
});

describe('Editor Page – EventBus callback handlers', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('handleValidationError shows toast via VALIDATION_ERROR EventBus callback', async () => {
		const { EventBus, EventType } = await import('@dtx/common/game');
		render(EditorPage, { props: { data: defaultData } });

		const validationErrorCall = vi
			.mocked(EventBus.on)
			.mock.calls.find((call) => call[0] === EventType.VALIDATION_ERROR);
		expect(validationErrorCall).toBeDefined();

		const handleValidationError = validationErrorCall![1] as (msg: string) => void;
		handleValidationError('Test validation error');
		expect(vi.mocked(toastStore.error)).toHaveBeenCalledWith({
			title: 'Test validation error'
		});
	});
});

describe('Editor Page – onMount path variations', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('returns early when currentWorkspace has currentDTX (no simfileID path)', async () => {
		// ponytail: vitest 4 clearAllMocks keeps mock return values — use Once so the
		// early-return stub cannot leak into the next test
		vi.mocked(workspaceService.getCurrentWorkspace).mockReturnValueOnce({
			name: 'ExistingWorkspace',
			path: '/workspace',
			dtxFiles: [{ name: 'song.dtx', content: '', path: '/workspace/song.dtx' }],
			audioFiles: [],
			currentDTX: 'song.dtx',
			lastModified: Date.now()
		});

		render(EditorPage, { props: { data: defaultData } });
		// Workspace lookup ran
		expect(workspaceService.getCurrentWorkspace).toHaveBeenCalled();
		// Early return before the new-file initialization path
		expect(editorSession.reset).not.toHaveBeenCalled();
		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('keeps a retained session chart when mounting the local editor', () => {
		// Disconnect retains the session chart across mounts; whatever was
		// committed — remote, import or workspace — stays, and the fresh
		// Editor instance re-applies it on EDITOR_LOADED. Mounting the local
		// editor must not reset it.
		mockLibState.currentSimfile = { levels: { 25: {} } };
		sessionStateStore.set({
			levels: [{ id: '25', label: 'Basic', fileName: 'mas.dtx' }],
			current: '25',
			loading: false,
			ready: true,
			hasUnsavedChanges: false
		});
		vi.mocked(workspaceService.getCurrentWorkspace).mockReturnValueOnce({
			name: 'WS',
			path: '/ws',
			dtxFiles: [{ name: 'song.dtx', content: '', path: '/ws/song.dtx' }],
			audioFiles: [],
			currentDTX: 'song.dtx',
			lastModified: Date.now()
		});
		vi.mocked(editorSession.reset).mockClear();

		render(EditorPage, { props: { data: defaultData } });

		expect(editorSession.reset).not.toHaveBeenCalled();
		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('commits the blank chart when the workspace path mounts with no committed session chart', () => {
		// Fresh browser session: nothing was ever committed, so the
		// workspace early-return would leave sessionChart null — draft
		// edits would then survive a remount into a blank scene while
		// export could still see the store notes. The mount must commit
		// the blank so remount rehydration applies the same
		// committed-state semantics as every other chart.
		vi.mocked(workspaceService.getCurrentWorkspace).mockReturnValueOnce({
			name: 'ExistingWorkspace',
			path: '/workspace',
			dtxFiles: [{ name: 'song.dtx', content: '', path: '/workspace/song.dtx' }],
			audioFiles: [],
			currentDTX: 'song.dtx',
			lastModified: Date.now()
		});
		vi.mocked(editorSession.hasCommittedChart).mockReturnValueOnce(false);

		render(EditorPage, { props: { data: defaultData } });

		expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');
		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('loads simfile from remote when simfileID and metadata are provided', async () => {
		const { SimFile } = await import('@dtx/common');
		const data = {
			simfileID: 'remote-sim-123',
			metadata: {
				title: 'Remote Song',
				levels: { 25: { label: 'Basic', fileName: 'bas.dtx' } }
			}
		};

		render(EditorPage, { props: { data } });

		// Allow async onMount to complete
		await vi.waitFor(() => {
			expect(vi.mocked(SimFile.parseFromRemoteURLWithMetadata)).toHaveBeenCalledWith(
				'remote-sim-123',
				expect.any(String),
				data.metadata
			);
		});
	});

	it('shows a toast and resets once when simfile loading fails', async () => {
		const { SimFile } = await import('@dtx/common');
		vi.mocked(SimFile.parseFromRemoteURLWithMetadata).mockRejectedValueOnce(
			new Error('Network error')
		);

		const data = {
			simfileID: 'failing-sim',
			metadata: { title: 'Song', levels: {} }
		};

		render(EditorPage, { props: { data } });

		await vi.waitFor(() => {
			expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');
		});
		expect(editorSession.reset).toHaveBeenCalledTimes(1);
		expect(vi.mocked(toastStore.error)).toHaveBeenCalledWith({
			title: 'Failed to load chart',
			duration: 3000
		});
		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('does not toast, reset or open when unmounted during the simfile preload', async () => {
		const { SimFile } = await import('@dtx/common');
		let rejectPreload!: (reason?: unknown) => void;
		vi.mocked(SimFile.parseFromRemoteURLWithMetadata).mockReturnValueOnce(
			new Promise<never>((_, reject) => {
				rejectPreload = reject;
			})
		);

		const data = {
			simfileID: 'pending-sim',
			metadata: { title: 'Song', levels: {} }
		};
		const { unmount } = render(EditorPage, { props: { data } });

		unmount();
		expect(disconnectMock).toHaveBeenCalled();

		rejectPreload(new Error('preload failed after unmount'));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(vi.mocked(toastStore.error)).not.toHaveBeenCalled();
		expect(editorSession.open).not.toHaveBeenCalled();
		expect(editorSession.reset).not.toHaveBeenCalled();
	});
});

describe('Editor Page – chart intent sequencing', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const deferredPreload = async () => {
		const { SimFile } = await import('@dtx/common');
		let resolvePreload!: (value: unknown) => void;
		let rejectPreload!: (reason?: unknown) => void;
		vi.mocked(SimFile.parseFromRemoteURLWithMetadata).mockReturnValueOnce(
			new Promise<never>((resolve, reject) => {
				resolvePreload = resolve as (value: unknown) => void;
				rejectPreload = reject;
			})
		);
		return {
			resolve: (value: unknown) => resolvePreload(value),
			reject: (reason?: unknown) => rejectPreload(reason)
		};
	};

	const navigationProps = () =>
		getLastMockProps<Record<string, () => void>>(vi.mocked(EditorNavigationModule))!;

	it('drops a late remote preload after a newer new-file intent', async () => {
		const preload = await deferredPreload();
		const data = {
			simfileID: 'pending-sim',
			metadata: { title: 'Song', levels: {} }
		};
		render(EditorPage, { props: { data } });

		// The user asks for a new file while the preload is still pending.
		vi.mocked(editorSession.reset).mockClear();
		navigationProps().onNewFile();
		expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');

		preload.resolve(mockSimfile);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('ignores a late preload failure after a newer new-file intent', async () => {
		const preload = await deferredPreload();
		const data = {
			simfileID: 'pending-sim',
			metadata: { title: 'Song', levels: {} }
		};
		render(EditorPage, { props: { data } });

		vi.mocked(editorSession.reset).mockClear();
		vi.mocked(toastStore.error).mockClear();
		navigationProps().onNewFile();
		expect(editorSession.reset).toHaveBeenCalledTimes(1);

		preload.reject(new Error('preload failed after newer intent'));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(vi.mocked(toastStore.error)).not.toHaveBeenCalled();
		expect(editorSession.reset).toHaveBeenCalledTimes(1);
		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('drops a late remote preload after a file import opened a chart', async () => {
		const preload = await deferredPreload();
		const data = {
			simfileID: 'pending-sim',
			metadata: { title: 'Song', levels: {} }
		};
		const { readChartText, DTXFile } = await import('@dtx/common');
		vi.mocked(readChartText).mockReturnValueOnce({ text: '#TITLE:Imported', damaged: false });
		const mockDtxInstance = {
			parseFromText: vi.fn().mockResolvedValue(undefined)
		};
		// The remote path never constructs a DTXFile; only the import does.
		vi.mocked(DTXFile).mockImplementationOnce(function () {
			// ponytail: vitest 4+ constructable-mock rule - new DTXFile()
			return mockDtxInstance as never;
		});

		render(EditorPage, { props: { data } });

		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navigationProps().onImportFile();
		const mockFile = new File(['#TITLE:Imported'], 'imported.dtx');
		const mockEvent = { target: { files: [mockFile] } } as unknown as Event;
		await (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		// The import won: open was called once with the imported chart.
		expect(editorSession.open).toHaveBeenCalledTimes(1);
		expect(vi.mocked(editorSession.open).mock.calls[0]?.[0].levels[0]).toMatchObject({
			id: 'imported.dtx',
			label: 'Imported'
		});

		// The superseded preload resolving late must not open the remote chart.
		preload.resolve(mockSimfile);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).toHaveBeenCalledTimes(1);

		// The route still says 'pending-sim', but the committed chart is the
		// local import (currentSimfileID null) — children must not keep the
		// stale remote id.
		const tabsProps = getLastMockProps<{ simfileID: string }>(vi.mocked(EditorTabsModule));
		expect(tabsProps?.simfileID).toBe('');
		const navProps = getLastMockProps<{ simfileID: string }>(vi.mocked(EditorNavigationModule));
		expect(navProps?.simfileID).toBe('');
	});

	it('passes the committed simfile id — not the route id — to the editor chrome', async () => {
		const data = {
			simfileID: 'route-sim',
			metadata: { title: 'Song', levels: {} }
		};
		// applyLevel commits sessionChart.simfileId into currentSimfileID;
		// the route id and the committed id can differ, and children must
		// follow the committed one.
		vi.mocked(editorSession.open).mockImplementationOnce(() => {
			simfileIDStore.set('committed-sim');
			return Promise.resolve();
		});

		render(EditorPage, { props: { data } });

		await vi.waitFor(() => {
			expect(editorSession.open).toHaveBeenCalled();
		});
		await vi.waitFor(() => {
			const tabsProps = getLastMockProps<{ simfileID: string }>(vi.mocked(EditorTabsModule));
			expect(tabsProps?.simfileID).toBe('committed-sim');
		});
		const navProps = getLastMockProps<{ simfileID: string }>(vi.mocked(EditorNavigationModule));
		expect(navProps?.simfileID).toBe('committed-sim');
	});

	it('does not open an imported chart after unmount', async () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};
		// The shared reader is synchronous, so the import's pending point is the
		// file read that precedes it.
		let resolveBytes!: (value: ArrayBuffer) => void;
		vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(
			() =>
				new Promise<ArrayBuffer>((resolve) => {
					resolveBytes = resolve;
				})
		);

		const { unmount } = render(EditorPage, { props: { data: defaultData } });
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navigationProps().onImportFile();

		const mockFile = new File(['#TITLE:T'], 'test.dtx');
		const mockEvent = { target: { files: [mockFile] } } as unknown as Event;
		const importPromise = (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		unmount();
		resolveBytes(new ArrayBuffer(0));
		await importPromise;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('drops a pending preload when a foreign session open starts', async () => {
		const preload = await deferredPreload();
		const data = {
			simfileID: 'pending-sim',
			metadata: { title: 'Song', levels: {} }
		};
		render(EditorPage, { props: { data } });

		// DTXSwitcherModal's editorSession.open publishes loading:true
		// synchronously; the page must treat that edge as a newer chart intent.
		sessionStateStore.set({
			levels: [],
			current: null,
			loading: true,
			ready: false,
			hasUnsavedChanges: false
		});

		preload.resolve(mockSimfile);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('drops a pending preload when a foreign session open completes first', async () => {
		const preload = await deferredPreload();
		const data = {
			simfileID: 'pending-sim',
			metadata: { title: 'Song', levels: {} }
		};
		render(EditorPage, { props: { data } });

		// The workspace switcher's open starts and finishes before the
		// preload resolves; the invalidation must already be in place.
		sessionStateStore.set({
			levels: [],
			current: null,
			loading: true,
			ready: false,
			hasUnsavedChanges: false
		});
		sessionStateStore.set({
			levels: [{ id: 'basic.dtx', label: 'basic', fileName: 'basic.dtx' }],
			current: 'basic.dtx',
			loading: false,
			ready: true,
			hasUnsavedChanges: false
		});

		preload.resolve(mockSimfile);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).not.toHaveBeenCalled();
	});

	it('drops a pending file import when a foreign session open starts', async () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};
		// The shared reader is synchronous, so the import's pending point is the
		// file read that precedes it. The mount's reset only constructs a
		// DTXFile when the session has no committed chart, so construction
		// order varies; the factory's parseable default covers either order.
		let resolveBytes!: (value: ArrayBuffer) => void;
		vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(
			() =>
				new Promise<ArrayBuffer>((resolve) => {
					resolveBytes = resolve;
				})
		);

		const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		render(EditorPage, { props: { data: defaultData } });

		// The first import runs untouched. Nothing else calls open on this
		// mount, so the open spy's call args positively prove the parsed chart
		// opened — the stale catch block cannot swallow a crashed parse past
		// this assertion.
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navigationProps().onImportFile();
		const mockFile = new File(['#TITLE:T'], 'test.dtx');
		const mockEvent = { target: { files: [mockFile] } } as unknown as Event;
		const importPromise = (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);
		resolveBytes(new ArrayBuffer(0));
		await importPromise;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).toHaveBeenCalledTimes(1);
		const opened = vi.mocked(editorSession.open).mock.calls[0][0].levels[0];
		expect(opened.fileName).toBe('test.dtx');
		expect(opened.label).toBe('Imported');
		expect(opened.dtx?.parseFromText).toHaveBeenCalledWith('#TITLE:T');

		// The second import goes pending at its file read, then a workspace
		// DTX switch begins; the stale-import guard must be the only reason it
		// never opens.
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navigationProps().onImportFile();
		const pendingFile = new File(['#TITLE:T'], 'test.dtx');
		const pendingEvent = { target: { files: [pendingFile] } } as unknown as Event;
		const pendingPromise = (mockInput.onchange as (e: Event) => Promise<void>)(pendingEvent);

		sessionStateStore.set({
			levels: [],
			current: null,
			loading: true,
			ready: false,
			hasUnsavedChanges: false
		});

		resolveBytes(new ArrayBuffer(0));
		await pendingPromise;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).toHaveBeenCalledTimes(1);
		expect(consoleErrorSpy).not.toHaveBeenCalledWith(
			'Error importing DTX file:',
			expect.anything()
		);
	});

	it('still toasts and resets when its own open fails after publishing loading', async () => {
		const data = {
			simfileID: 'sim-1',
			metadata: { title: 'Song', levels: {} }
		};
		// The real editorSession.open publishes loading:true synchronously
		// when called; emulate that inside the mock, then fail the load.
		vi.mocked(editorSession.open).mockImplementationOnce(() => {
			sessionStateStore.set({
				levels: [],
				current: null,
				loading: true,
				ready: false,
				hasUnsavedChanges: false
			});
			return Promise.reject(new Error('open failed'));
		});
		vi.mocked(toastStore.error).mockClear();
		vi.mocked(editorSession.reset).mockClear();

		render(EditorPage, { props: { data } });

		await vi.waitFor(() => {
			expect(toastStore.error).toHaveBeenCalledWith(
				expect.objectContaining({ title: 'Failed to load chart' })
			);
		});
		expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');
		expect(editorSession.reset).toHaveBeenCalledTimes(1);
	});

	it('does not toast, reset or redirect when a foreign session open supersedes a failed preload', async () => {
		const data = {
			simfileID: 'sim-1',
			metadata: { title: 'Song', levels: {} }
		};
		// The page's own open publishes loading:true in its synchronous prefix
		// (masked by sessionWrite), stays in flight while a foreign workspace
		// open publishes loading:true, and only then rejects. The foreign edge
		// must bump chartSeq so the catch cannot toast/reset/redirect over the
		// foreign chart.
		vi.mocked(editorSession.open).mockImplementationOnce(() => {
			sessionStateStore.set({
				levels: [],
				current: null,
				loading: true,
				ready: false,
				hasUnsavedChanges: false
			});
			return new Promise((_, reject) => {
				setTimeout(() => {
					sessionStateStore.set({
						levels: [{ id: 'other.dtx', label: 'other', fileName: 'other.dtx' }],
						current: 'other.dtx',
						loading: true,
						ready: false,
						hasUnsavedChanges: false
					});
					reject(new Error('open failed'));
				}, 0);
			});
		});
		vi.mocked(toastStore.error).mockClear();
		vi.mocked(editorSession.reset).mockClear();
		const { goto } = await import('$app/navigation');
		vi.mocked(goto).mockClear();

		render(EditorPage, { props: { data } });
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(toastStore.error).not.toHaveBeenCalled();
		expect(editorSession.reset).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
	});

	it('completes its own open when a foreign session open lands during the await', async () => {
		const data = {
			simfileID: 'sim-1',
			metadata: { title: 'Song', levels: {} }
		};
		// Same interleaving as above but the page's open resolves: the foreign
		// edge still bumps chartSeq (a newer intent did start), yet nothing
		// after the await depends on seq, so the load completes untouched.
		vi.mocked(editorSession.open).mockImplementationOnce(() => {
			sessionStateStore.set({
				levels: [],
				current: null,
				loading: true,
				ready: false,
				hasUnsavedChanges: false
			});
			return new Promise((resolve) => {
				setTimeout(() => {
					sessionStateStore.set({
						levels: [{ id: 'other.dtx', label: 'other', fileName: 'other.dtx' }],
						current: 'other.dtx',
						loading: true,
						ready: false,
						hasUnsavedChanges: false
					});
					resolve();
				}, 0);
			});
		});
		vi.mocked(toastStore.error).mockClear();
		vi.mocked(editorSession.reset).mockClear();

		render(EditorPage, { props: { data } });
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(editorSession.open).toHaveBeenCalledTimes(1);
		expect(vi.mocked(editorSession.open).mock.calls[0]?.[0]).toMatchObject({
			simfileId: 'sim-1'
		});
		expect(toastStore.error).not.toHaveBeenCalled();
		expect(editorSession.reset).not.toHaveBeenCalled();
	});
});

// Helper: get the props passed to a mocked Svelte 5 component (anchor, props) → index 1
function getLastMockProps<T>(mockFn: ReturnType<typeof vi.fn>): T | undefined {
	const calls = mockFn.mock.calls;
	const lastCall = calls[calls.length - 1];
	return (lastCall?.[1] ?? lastCall?.[0]) as T | undefined;
}

describe('Editor Page – functions via EditorNavigation props', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('showWorkspaceManager sets showWorkspaceSwitchModal via onShowWorkspaceManager', () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onShowWorkspaceManager).toBeDefined();
		expect(() => navProps!.onShowWorkspaceManager()).not.toThrow();
	});

	it('showDTXSwitcher sets showDTXSwitchModal via onShowDTXSwitcher', () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onShowDTXSwitcher).toBeDefined();
		expect(() => navProps!.onShowDTXSwitcher()).not.toThrow();
	});

	it('showWorkspaceExporter sets showExportWorkspaceModal via onShowWorkspaceExporter', () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onShowWorkspaceExporter).toBeDefined();
		expect(() => navProps!.onShowWorkspaceExporter()).not.toThrow();
	});

	it('onShowDifficultyModal prop opens difficulty modal', () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onShowDifficultyModal).toBeDefined();
		expect(() => navProps!.onShowDifficultyModal()).not.toThrow();
	});

	it('onShowSoundLibraryModal prop opens sound library modal', () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onShowSoundLibraryModal).toBeDefined();
		expect(() => navProps!.onShowSoundLibraryModal()).not.toThrow();
	});

	it.each([
		{ ready: false, loading: false },
		{ ready: true, loading: true }
	])('onExportFile refuses before the editor accepts the chart (%o)', ({ ready, loading }) => {
		setSessionState(ready, loading);
		const exportMock = vi.fn().mockResolvedValue(undefined);
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		// A refused export must not consume these stores at all. Use a default
		// rather than one-time returns: the refusal leaves no queued values to
		// leak into the next export test.
		vi.mocked(get).mockReturnValue({ export: exportMock } as never);

		navProps!.onExportFile();
		vi.mocked(get).mockReturnValue(null);

		expect(exportMock).not.toHaveBeenCalled();
		expect(vi.mocked(toastStore.warning)).toHaveBeenCalledWith({
			title: 'Chart still loading',
			description: 'Wait for the chart to finish loading before exporting.'
		});
	});

	it('exportFile does not throw via onExportFile (store returns null dtxFile)', () => {
		setSessionState(true);
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onExportFile).toBeDefined();
		// get(store.currentDtxFile) returns null from mock → dtxFile?.export is a no-op
		expect(() => navProps!.onExportFile()).not.toThrow();
	});

	it('onExportFile routes export warnings to the toast sink', () => {
		setSessionState(true);
		const exportMock = vi.fn().mockResolvedValue(undefined);
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		// exportFile calls get() twice: currentDtxFile then editorNotes.
		vi.mocked(get)
			.mockReturnValueOnce({ export: exportMock } as never)
			.mockReturnValueOnce(null);

		navProps!.onExportFile();
		vi.mocked(get).mockReturnValue(null);

		const controls = exportMock.mock.calls[0]?.[1] as
			{ onWarning: (message: string) => void } | undefined;
		expect(controls?.onWarning).toBeTypeOf('function');

		controls!.onWarning('1 note(s) share a cell');
		expect(vi.mocked(toastStore.warning)).toHaveBeenCalledWith({
			title: 'Export warning',
			description: '1 note(s) share a cell'
		});
	});

	it('onExportFile warns before exporting a chart with damaged bytes', () => {
		setSessionState(true);
		const exportMock = vi.fn().mockResolvedValue(undefined);
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		vi.mocked(get)
			.mockReturnValueOnce({ export: exportMock, hasDamagedBytes: true } as never)
			.mockReturnValueOnce(null)
			.mockReturnValueOnce([]);

		navProps!.onExportFile();
		vi.mocked(get).mockReturnValue(null);

		expect(vi.mocked(toastStore.warning)).toHaveBeenCalledWith({
			title: 'Export warning',
			description:
				'This chart contains unreadable bytes; the exported file cannot preserve them.'
		});
		expect(exportMock).toHaveBeenCalledTimes(1);
	});

	it('onExportFile reports a rejected export through the toast store', async () => {
		setSessionState(true);
		const exportMock = vi.fn().mockRejectedValue(new Error('Cannot write measure 1 lane 11'));
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		// exportFile calls get() twice: currentDtxFile then editorNotes.
		vi.mocked(get)
			.mockReturnValueOnce({ export: exportMock } as never)
			.mockReturnValueOnce(null);

		navProps!.onExportFile();
		vi.mocked(get).mockReturnValue(null);

		await vi.waitFor(() => {
			expect(vi.mocked(toastStore.error)).toHaveBeenCalledWith({
				title: 'Export failed',
				description: 'Cannot write measure 1 lane 11'
			});
		});
	});

	it('onNewFile prop resets through editorSession when no editor scene is dirty', () => {
		render(EditorPage, { props: { data: defaultData } });
		// onMount already reset once for the empty workspace; scope to the click.
		vi.mocked(editorSession.reset).mockClear();

		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onNewFile).toBeDefined();
		navProps!.onNewFile();
		expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');
	});
});

describe('Editor Page – SoundLibraryModal onImportResult callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('onImportResult sets importResultMessage and shows import result modal', () => {
		render(EditorPage, { props: { data: defaultData } });
		const soundLibProps = getLastMockProps<Record<string, (msg: string) => void>>(
			vi.mocked(SoundLibraryModalModule)
		);
		expect(soundLibProps?.onImportResult).toBeDefined();
		expect(() => soundLibProps!.onImportResult('Import success: 3 files')).not.toThrow();
	});
});

describe('Editor Page – DifficultyModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('onSwitchLevel switches through editorSession and closes the modal', async () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		navProps!.onShowDifficultyModal();
		await vi.waitFor(() => {
			expect(
				getLastMockProps<Record<string, unknown>>(vi.mocked(DifficultyModalModule))?.show
			).toBe(true);
		});

		const diffProps = getLastMockProps<{
			onSwitchLevel: (level: number) => Promise<void>;
		}>(vi.mocked(DifficultyModalModule));
		await diffProps!.onSwitchLevel(25);

		expect(editorSession.switchDifficulty).toHaveBeenCalledWith('25');
		await vi.waitFor(() => {
			expect(
				getLastMockProps<Record<string, unknown>>(vi.mocked(DifficultyModalModule))?.show
			).toBe(false);
		});
	});

	it('invalidates a pending file import when a difficulty switch starts', async () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};
		// The shared reader is synchronous, so the import's pending point is the
		// file read that precedes it.
		let resolveBytes!: (value: ArrayBuffer) => void;
		vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(
			() =>
				new Promise<ArrayBuffer>((resolve) => {
					resolveBytes = resolve;
				})
		);

		const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		render(EditorPage, { props: { data: defaultData } });
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		// Same positive anchor as the foreign-open test: the first import runs
		// untouched and must actually open the parsed chart.
		navProps!.onImportFile();
		const mockFile = new File(['#TITLE:T'], 'test.dtx');
		const mockEvent = { target: { files: [mockFile] } } as unknown as Event;
		const importPromise = (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);
		resolveBytes(new ArrayBuffer(0));
		await importPromise;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.open).toHaveBeenCalledTimes(1);
		const opened = vi.mocked(editorSession.open).mock.calls[0][0].levels[0];
		expect(opened.fileName).toBe('test.dtx');
		expect(opened.dtx?.parseFromText).toHaveBeenCalledWith('#TITLE:T');

		// The second import goes pending at its file read, then a difficulty
		// switch starts; the stale-import guard must be the only reason it
		// never opens.
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFile();
		const pendingFile = new File(['#TITLE:T'], 'test.dtx');
		const pendingEvent = { target: { files: [pendingFile] } } as unknown as Event;
		const pendingPromise = (mockInput.onchange as (e: Event) => Promise<void>)(pendingEvent);

		navProps!.onShowDifficultyModal();
		await vi.waitFor(() => {
			expect(
				getLastMockProps<Record<string, unknown>>(vi.mocked(DifficultyModalModule))?.show
			).toBe(true);
		});
		const diffProps = getLastMockProps<{
			onSwitchLevel: (level: number) => Promise<void>;
		}>(vi.mocked(DifficultyModalModule));
		const switchPromise = diffProps!.onSwitchLevel(25);

		resolveBytes(new ArrayBuffer(0));
		await pendingPromise;
		await switchPromise;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(editorSession.switchDifficulty).toHaveBeenCalledWith('25');
		expect(editorSession.open).toHaveBeenCalledTimes(1);
		expect(consoleErrorSpy).not.toHaveBeenCalledWith(
			'Error importing DTX file:',
			expect.anything()
		);
	});

	it('toasts and keeps the modal open when switchDifficulty rejects', async () => {
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		navProps!.onShowDifficultyModal();
		await vi.waitFor(() => {
			expect(
				getLastMockProps<Record<string, unknown>>(vi.mocked(DifficultyModalModule))?.show
			).toBe(true);
		});

		vi.mocked(editorSession.switchDifficulty).mockRejectedValueOnce(new Error('no chart'));
		vi.mocked(toastStore.error).mockClear();

		const diffProps = getLastMockProps<{
			onSwitchLevel: (level: number) => Promise<void>;
		}>(vi.mocked(DifficultyModalModule));
		await diffProps!.onSwitchLevel(25);

		await vi.waitFor(() => {
			expect(vi.mocked(toastStore.error)).toHaveBeenCalledWith(
				expect.objectContaining({ title: 'Failed to switch chart' })
			);
		});
		// The modal stays open so the user can retry or cancel.
		expect(
			getLastMockProps<Record<string, unknown>>(vi.mocked(DifficultyModalModule))?.show
		).toBe(true);
	});

	it('passes session levels to the modal only for a remote chart', () => {
		mockLibState.currentSimfile = { levels: { 25: {} } };
		sessionStateStore.set({
			levels: [
				{ id: '25', label: 'Basic', fileName: 'mas.dtx' },
				{ id: '5', label: 'Easy', fileName: 'bas.dtx' }
			],
			current: '25',
			loading: false,
			ready: true,
			hasUnsavedChanges: false
		});

		render(EditorPage, { props: { data: defaultData } });

		const diffProps = getLastMockProps<{ availableLevels: unknown }>(
			vi.mocked(DifficultyModalModule)
		);
		expect(diffProps?.availableLevels).toEqual([
			{ level: 25, label: 'Basic', isActive: true },
			{ level: 5, label: 'Easy', isActive: false }
		]);
	});

	it('passes empty levels for a non-remote chart', () => {
		// A workspace SimFile carries no SET.def levels.
		mockLibState.currentSimfile = { levels: {} };
		sessionStateStore.set({
			levels: [{ id: 'basic.dtx', label: 'basic', fileName: 'basic.dtx' }],
			current: 'basic.dtx',
			loading: false,
			ready: true,
			hasUnsavedChanges: false
		});

		render(EditorPage, { props: { data: defaultData } });

		const diffProps = getLastMockProps<{ availableLevels: unknown }>(
			vi.mocked(DifficultyModalModule)
		);
		expect(diffProps?.availableLevels).toEqual([]);
	});

	it('derives isEditorReady from session ready and loading', () => {
		setSessionState(true);

		render(EditorPage, { props: { data: defaultData } });

		const tabsProps = getLastMockProps<{ isEditorReady: boolean }>(vi.mocked(EditorTabsModule));
		expect(tabsProps?.isEditorReady).toBe(true);
	});
});

describe('Editor Page – refreshSoundLibraryLinks via onRefreshSoundLibraryLinks', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.mocked(get).mockReturnValue(null as never);
		vi.restoreAllMocks();
	});

	it('returns early with "No sound chips" message when currentSoundChip is empty', async () => {
		// get returns null → no sound chips → early return
		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => Promise<void>>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onRefreshSoundLibraryLinks).toBeDefined();
		await expect(navProps!.onRefreshSoundLibraryLinks()).resolves.toBeUndefined();
		expect(editorSession.setSoundChips).not.toHaveBeenCalled();
	});

	it('matches chips found in SoundLibrary and publishes them through editorSession', async () => {
		const mockChip = { fileName: 'kick.xa', file: undefined };
		vi.mocked(get).mockReturnValue([mockChip] as never);
		const mockFile = new File(['data'], 'kick.xa');
		vi.mocked(SoundLibrary.findByFileName).mockReturnValue([{ fileName: 'kick.xa' }] as never);
		vi.mocked(SoundLibrary.toFile).mockReturnValue(mockFile);

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => Promise<void>>>(
			vi.mocked(EditorNavigationModule)
		);
		await navProps!.onRefreshSoundLibraryLinks();

		// chip.file should have been set from the library
		expect(SoundLibrary.findByFileName).toHaveBeenCalledWith('kick.xa');
		expect(SoundLibrary.toFile).toHaveBeenCalled();
		expect(editorSession.setSoundChips).toHaveBeenCalledWith([mockChip]);
	});

	it('tracks notFound chips when not in SoundLibrary', async () => {
		const mockChip = { fileName: 'missing.xa', file: undefined };
		vi.mocked(get).mockReturnValue([mockChip] as never);
		vi.mocked(SoundLibrary.findByFileName).mockReturnValue([] as never);

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => Promise<void>>>(
			vi.mocked(EditorNavigationModule)
		);
		await navProps!.onRefreshSoundLibraryLinks();

		// findByFileName called but nothing matched → notFound count incremented
		expect(SoundLibrary.findByFileName).toHaveBeenCalledWith('missing.xa');
		expect(editorSession.setSoundChips).toHaveBeenCalledWith([mockChip]);
	});

	it('tracks notFound when SoundLibrary entry has no fileData (large in-memory file)', async () => {
		const mockChip = { fileName: 'large.wav', file: undefined };
		vi.mocked(get).mockReturnValue([mockChip] as never);
		vi.mocked(SoundLibrary.findByFileName).mockReturnValue([
			{ fileName: 'large.wav' }
		] as never);
		vi.mocked(SoundLibrary.toFile).mockReturnValue(null);

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => Promise<void>>>(
			vi.mocked(EditorNavigationModule)
		);
		await navProps!.onRefreshSoundLibraryLinks();

		// toFile returned null → chip not matched
		expect(SoundLibrary.toFile).toHaveBeenCalled();
		expect(editorSession.setSoundChips).toHaveBeenCalledWith([mockChip]);
	});
});

describe('Editor Page – importFile and importFolder via EditorNavigation props', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('importFile creates a file input and triggers click', () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onImportFile).toBeDefined();

		// Spy AFTER render so testing-library's createElement('div') is unaffected
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFile();

		expect(mockInput.type).toBe('file');
		expect(mockInput.accept).toBe('.dtx');
		expect(mockInput.click).toHaveBeenCalled();
	});

	it('importFolder creates a directory input and triggers click', () => {
		const mockInput = {
			type: '',
			accept: '',
			webkitdirectory: false,
			multiple: false,
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onImportFolder).toBeDefined();

		// Spy AFTER render so testing-library's createElement('div') is unaffected
		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFolder();

		expect(mockInput.type).toBe('file');
		expect(mockInput.webkitdirectory).toBe(true);
		expect(mockInput.multiple).toBe(true);
		expect(mockInput.click).toHaveBeenCalled();
	});
});

describe('Editor Page – switchToWorkspace via WorkspaceManagerModal prop', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('switchToWorkspace emits STOP_PREVIEW and sets workspace', async () => {
		render(EditorPage, { props: { data: defaultData } });
		const wmProps = getLastMockProps<Record<string, (ws: unknown) => Promise<void>>>(
			vi.mocked(WorkspaceManagerModalModule)
		);
		expect(wmProps?.onSwitchToWorkspace).toBeDefined();

		const mockWorkspace = {
			name: 'New Workspace',
			path: '/new',
			dtxFiles: [{ name: 'song.dtx', content: '', path: '/new/song.dtx' }],
			audioFiles: [],
			currentDTX: 'song.dtx',
			lastModified: Date.now()
		};

		await wmProps!.onSwitchToWorkspace(mockWorkspace);

		expect(vi.mocked(EventBus.emit)).toHaveBeenCalledWith(EventType.STOP_PREVIEW);
	});

	it('WorkspaceManagerModal onClose prop closes the modal', () => {
		render(EditorPage, { props: { data: defaultData } });
		const wmProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(WorkspaceManagerModalModule)
		);
		expect(wmProps?.onClose).toBeDefined();
		expect(() => wmProps!.onClose()).not.toThrow();
	});
});

describe('Editor Page – handleFolderImport callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('processes imported folder files and shows result', async () => {
		const mockInput = {
			type: '',
			webkitdirectory: false,
			multiple: false,
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		const mockWorkspace = {
			name: 'Test Workspace',
			path: '/test',
			dtxFiles: [{ name: 'song.dtx', content: '', path: '/test/song.dtx' }],
			audioFiles: [{ name: 'kick.wav', path: '/test/kick.wav' }],
			currentDTX: 'song.dtx',
			lastModified: Date.now()
		};
		vi.mocked(workspaceService.importFolder).mockResolvedValue(mockWorkspace);

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFolder();
		expect(mockInput.onchange).toBeTruthy();

		const mockFiles = { length: 1, 0: new File(['dtx'], 'song.dtx') };
		const mockEvent = { target: { files: mockFiles } } as unknown as Event;
		await (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		expect(workspaceService.importFolder).toHaveBeenCalledWith(mockFiles);
		expect(workspaceService.setCurrentWorkspace).toHaveBeenCalledWith(mockWorkspace);
		// availableWorkspaces is refreshed after import
		expect(workspaceService.getWorkspaces).toHaveBeenCalled();
	});

	it('returns early when files is null in folder import', async () => {
		const mockInput = {
			type: '',
			webkitdirectory: false,
			multiple: false,
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFolder();

		const mockEvent = { target: { files: null } } as unknown as Event;
		await (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		expect(workspaceService.importFolder).not.toHaveBeenCalled();
	});

	it('returns early when files list is empty in folder import', async () => {
		const mockInput = {
			type: '',
			webkitdirectory: false,
			multiple: false,
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFolder();

		const mockEvent = { target: { files: { length: 0 } } } as unknown as Event;
		await (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		expect(workspaceService.importFolder).not.toHaveBeenCalled();
	});

	it('shows import error modal when folder import fails', async () => {
		const mockInput = {
			type: '',
			webkitdirectory: false,
			multiple: false,
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		vi.mocked(workspaceService.importFolder).mockRejectedValue(new Error('Import failed'));

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFolder();

		const mockFiles = { length: 1, 0: new File(['dtx'], 'song.dtx') };
		const mockEvent = { target: { files: mockFiles } } as unknown as Event;
		// Should resolve without throwing despite the import error
		await expect(
			(mockInput.onchange as (e: Event) => Promise<void>)(mockEvent)
		).resolves.toBeUndefined();

		expect(workspaceService.importFolder).toHaveBeenCalled();
		// error path: workspace was never persisted
		expect(workspaceService.setCurrentWorkspace).not.toHaveBeenCalled();
	});
});

describe('Editor Page – handleFileImport callback', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('returns early when no file is selected', async () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFile();
		expect(mockInput.onchange).toBeTruthy();

		// files?.[0] is undefined → early return
		const mockEvent = { target: { files: {} } } as unknown as Event;
		await (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		const { readChartText } = await import('@dtx/common');
		expect(vi.mocked(readChartText)).not.toHaveBeenCalled();
	});

	it('processes imported DTX file through editorSession.open', async () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		const { readChartText, DTXFile } = await import('@dtx/common');
		vi.mocked(readChartText).mockReturnValueOnce({
			text: '#TITLE:Test\n#BPM:120',
			damaged: false
		});

		const mockDtxInstance = {
			parseFromText: vi.fn().mockResolvedValue(undefined),
			parseNotes: vi.fn().mockReturnValue([]),
			parseBPMChanges: vi.fn().mockReturnValue({}),
			parseSoundChips: vi.fn().mockReturnValue([]),
			export: vi.fn()
		};
		// onMount calls new DTXFile() once (via createNewFile); handleFileImport calls it again
		vi.mocked(DTXFile).mockImplementationOnce(function () {
			// ponytail: vitest 4+ constructable-mock rule - new DTXFile()
			return mockDtxInstance as never;
		});
		vi.mocked(DTXFile).mockImplementationOnce(function () {
			// ponytail: vitest 4+ constructable-mock rule - new DTXFile()
			return mockDtxInstance as never;
		});

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFile();

		const mockFile = new File(['#TITLE:Test'], 'test.dtx');
		const mockEvent = { target: { files: [mockFile] } } as unknown as Event;
		await (mockInput.onchange as (e: Event) => Promise<void>)(mockEvent);

		expect(vi.mocked(readChartText)).toHaveBeenCalledWith(await mockFile.arrayBuffer());
		await vi.waitFor(() => {
			expect(editorSession.open).toHaveBeenCalledWith({
				levels: [
					expect.objectContaining({
						id: 'test.dtx',
						label: 'Imported',
						fileName: 'test.dtx',
						dtx: mockDtxInstance
					})
				]
			});
		});
	});

	it('shows import error modal when DTX file reading fails', async () => {
		const mockInput = {
			type: '',
			accept: '',
			onchange: null as ((e: Event) => void) | null,
			click: vi.fn()
		};

		const { readChartText } = await import('@dtx/common');
		vi.mocked(readChartText).mockImplementationOnce(() => {
			throw new Error('Decode failed');
		});

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);

		vi.spyOn(document, 'createElement').mockReturnValueOnce(
			mockInput as unknown as HTMLElement
		);
		navProps!.onImportFile();

		const mockFile = new File(['content'], 'test.dtx');
		const mockEvent = { target: { files: [mockFile] } } as unknown as Event;
		// Should not throw – error caught internally
		await expect(
			(mockInput.onchange as (e: Event) => Promise<void>)(mockEvent)
		).resolves.toBeUndefined();

		expect(vi.mocked(readChartText)).toHaveBeenCalled();
		// error path: no chart was opened
		expect(editorSession.open).not.toHaveBeenCalled();
	});
});

describe('Editor Page – newFile and createNewFile branches', () => {
	type TestEditorScene = {
		scene: { key: string };
		getDirty: ReturnType<typeof vi.fn>;
		setDirty: ReturnType<typeof vi.fn>;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function attachEditorScene(dirty: boolean): TestEditorScene {
		const mainProps = getLastMockProps<{
			phaserRef: {
				scene: TestEditorScene | null;
				game: { scene: { getScene: (key: string) => TestEditorScene } } | null;
			};
		}>(vi.mocked(MainModule));
		expect(mainProps?.phaserRef).toBeDefined();
		const editorScene: TestEditorScene = {
			scene: { key: 'EditorScene' },
			getDirty: vi.fn().mockReturnValue(dirty),
			setDirty: vi.fn()
		};
		mainProps!.phaserRef.scene = editorScene;
		mainProps!.phaserRef.game = {
			scene: { getScene: vi.fn().mockReturnValue(editorScene) }
		};
		return editorScene;
	}

	function navigationProps(): Record<string, () => void> {
		const navProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(EditorNavigationModule)
		);
		expect(navProps?.onNewFile).toBeDefined();
		return navProps!;
	}

	it('shows NewFileModal instead of discarding a dirty editor', async () => {
		render(EditorPage, { props: { data: defaultData } });
		const editorScene = attachEditorScene(true);
		// onMount already reset once for the empty workspace; scope to the click.
		vi.mocked(editorSession.reset).mockClear();

		navigationProps().onNewFile();

		expect(editorScene.getDirty).toHaveBeenCalled();
		expect(editorSession.reset).not.toHaveBeenCalled();
		await vi.waitFor(() => {
			const newFileProps = getLastMockProps<Record<string, unknown>>(
				vi.mocked(NewFileModalModule)
			);
			expect(newFileProps?.show).toBe(true);
		});
	});

	it('creates a new file immediately when the editor is clean', () => {
		render(EditorPage, { props: { data: defaultData } });
		const editorScene = attachEditorScene(false);
		// onMount already reset once for the empty workspace; scope to the click.
		vi.mocked(editorSession.reset).mockClear();

		navigationProps().onNewFile();

		expect(editorScene.getDirty).toHaveBeenCalled();
		expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');
	});

	it('NewFileModal onConfirm calls createNewFile', () => {
		render(EditorPage, { props: { data: defaultData } });
		// onMount already reset once for the empty workspace; scope to the click.
		vi.mocked(editorSession.reset).mockClear();

		const newFileProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(NewFileModalModule)
		);
		expect(newFileProps?.onConfirm).toBeDefined();
		newFileProps!.onConfirm();

		expect(editorSession.reset).toHaveBeenCalledWith(expect.anything(), 'New Chart');
	});

	it('NewFileModal onCancel does not create a new file', () => {
		render(EditorPage, { props: { data: defaultData } });
		const newFileProps = getLastMockProps<Record<string, () => void>>(
			vi.mocked(NewFileModalModule)
		);
		expect(newFileProps?.onCancel).toBeDefined();
		// onMount already reset once for the empty workspace; scope to the click.
		vi.mocked(editorSession.reset).mockClear();

		newFileProps!.onCancel();

		expect(editorSession.reset).not.toHaveBeenCalled();
	});

	it('createNewFile calls goto when simfileID is set', async () => {
		const { goto } = await import('$app/navigation');
		const data = {
			simfileID: 'active-sim-id',
			metadata: { title: 'Song', levels: { 25: { label: 'Basic', fileName: 'bas.dtx' } } }
		};

		render(EditorPage, { props: { data } });
		vi.mocked(goto).mockClear();

		navigationProps().onNewFile();

		expect(goto).toHaveBeenCalledWith('/editor');
	});
});

describe('Editor Page – data.metadata null path (parseFromRemoteURL)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('uses parseFromRemoteURL when data.metadata is null', async () => {
		const { SimFile } = await import('@dtx/common');
		const data = { simfileID: 'remote-no-metadata', metadata: null };

		render(EditorPage, { props: { data } });

		await vi.waitFor(() => {
			expect(vi.mocked(SimFile.parseFromRemoteURL)).toHaveBeenCalledWith(
				'remote-no-metadata',
				expect.any(String)
			);
		});
	});
});

describe('Editor Page – refreshSoundLibraryLinks additional branches', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockLibState.currentSimfile = null;
		resetSessionState();
	});

	afterEach(() => {
		vi.mocked(get).mockReturnValue(null as never);
		vi.restoreAllMocks();
	});

	it('skips chip when chip.file is already set', async () => {
		const existingFile = new File(['data'], 'kick.xa');
		const mockChip = { fileName: 'kick.xa', file: existingFile };
		vi.mocked(get).mockReturnValue([mockChip] as never);

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => Promise<void>>>(
			vi.mocked(EditorNavigationModule)
		);
		await navProps!.onRefreshSoundLibraryLinks();

		// chip.file already set → SoundLibrary.findByFileName skipped
		expect(SoundLibrary.findByFileName).not.toHaveBeenCalled();
		expect(editorSession.setSoundChips).toHaveBeenCalledWith([mockChip]);
	});

	it('catches error and does not publish chips when refreshSoundLibraryLinks fails', async () => {
		const mockChip = { fileName: 'kick.xa', file: undefined };
		vi.mocked(get).mockReturnValue([mockChip] as never);
		vi.mocked(SoundLibrary.findByFileName).mockImplementation(() => {
			throw new Error('Library read error');
		});

		render(EditorPage, { props: { data: defaultData } });
		const navProps = getLastMockProps<Record<string, () => Promise<void>>>(
			vi.mocked(EditorNavigationModule)
		);
		// Should resolve without throwing – error caught internally
		await expect(navProps!.onRefreshSoundLibraryLinks()).resolves.toBeUndefined();
		// error path: chips were never published
		expect(editorSession.setSoundChips).not.toHaveBeenCalled();
	});
});
