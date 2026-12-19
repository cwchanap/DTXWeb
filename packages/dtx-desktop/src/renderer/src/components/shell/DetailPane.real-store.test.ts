import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { workspaceStore, type TreeNode } from '../../stores/workspaceStore';
import { authStore } from '../../stores/authStore';
import { pendingDeviceLinkStore } from '../../stores/pendingDeviceLinkStore';
import { googleDriveStore } from '../../stores/googleDriveStore';
import { linkingService } from '../../services/linkingService';
import { workspaceService } from '../../services/workspaceService';
import { linkageCacheService } from '../../services/linkageCacheService';

vi.mock('@lucide/svelte');
vi.mock('../CloudSongAutocomplete.svelte', () => ({ default: vi.fn() }));
vi.mock('../CloudSongDetail.svelte', () => ({ default: vi.fn() }));

const { mockDesktopHost } = vi.hoisted(() => ({
	mockDesktopHost: {
		listFiles: vi.fn(),
		readFile: vi.fn(),
		loadAssetFiles: vi.fn(),
		createSimfileRecord: vi.fn(),
		discoverBackupFolders: vi.fn(),
		getNextDisplayId: vi.fn(),
		fetchCloudSong: vi.fn(),
		updateSimfileRecord: vi.fn(),
		exportSongToZip: vi.fn(),
		parseDtxFiles: vi.fn(),
		uploadFile: vi.fn(),
		uploadSongZipToGoogleDrive: vi.fn(),
		cancelGoogleDriveUpload: vi.fn(),
		onGoogleDriveUploadProgress: vi.fn(),
		simfileDriveBackup: vi.fn(),
		createLinkedDraft: vi.fn(),
		linkBackupFolder: vi.fn(),
		unlinkBackupFolder: vi.fn(),
		setWorkspaceSongLink: vi.fn(),
		setWorkspaceSongLinkIfCurrent: vi.fn(),
		setWorkspaceSongLinkIfValue: vi.fn(),
		removeWorkspaceSongLink: vi.fn(),
		readWorkspaceSongLinks: vi.fn(),
		openAccountDriveSettings: vi.fn(),
		openExternalUrl: vi.fn(),
		getDriveBackupStatus: vi.fn(),
		getDefaultDownloadsDir: vi.fn()
	}
}));

vi.mock('../../services/desktopHost', () => ({
	desktopHost: mockDesktopHost
}));

import DetailPane from './DetailPane.svelte';
import { ChartDetail } from '@dtx/common/components';

const makeLinkedSimFile = (id = 1) => ({
	id,
	title: 'Test Song',
	artist: 'Test Artist',
	bpm: 120,
	displayId: 1,
	userId: 'test-user',
	googleDriveFileId: null,
	isPublished: false,
	downloadUrl: '',
	previewUrl: '',
	videoPreviewUrl: '',
	publishDate: '2024-01-01',
	createdAt: '2024-01-01T00:00:00Z',
	updatedAt: '2024-01-01T00:00:00Z',
	dtxFiles: []
});

const makeNode = (name: string, path: string, overrides: Partial<TreeNode> = {}): TreeNode => ({
	name,
	path,
	isExpanded: false,
	isLoading: false,
	children: [],
	hasChildren: false,
	containsDtxFiles: true,
	songTitle: null,
	linkedSimFileId: null,
	linkedSimFile: null,
	...overrides
});

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
};

const getLastChartDetailProps = () => {
	const calls = vi.mocked(ChartDetail).mock.calls;
	const lastCall = calls[calls.length - 1];
	return (lastCall?.[1] ?? lastCall?.[0]) as
		| {
				$$events?: {
					onSave?: (event: { detail: Record<string, unknown> }) => Promise<void> | void;
				};
		  }
		| undefined;
};

const mockStatefulDeviceLinks = (): void => {
	const links = new Map<string, string>();
	mockDesktopHost.readWorkspaceSongLinks.mockImplementation(async (paths: string[]) => {
		const result: Record<string, string> = {};
		for (const path of paths) {
			const simfileId = links.get(path);
			if (simfileId) result[path] = simfileId;
		}
		return result;
	});
	mockDesktopHost.setWorkspaceSongLinkIfCurrent.mockImplementation(
		async (path: string, simfileId: string) => {
			const current = links.get(path);
			if (current && current !== simfileId) return 'changed';
			links.set(path, simfileId);
			return 'set';
		}
	);
};

const confirmRestoredLink = async (path: string, simfileId: string): Promise<void> => {
	const outcome = await linkingService.confirmRestoreCandidates([
		{
			path,
			name: path.split('/').pop() ?? path,
			simfileId,
			folderId: null,
			folderName: null,
			ownerId: 'user-1',
			workspacePath: '/ws-1',
			offerGeneration: linkingService.currentRestoreOfferGeneration()
		}
	]);
	expect(outcome).toEqual({ linked: [path], failed: [], stopped: false });
};

describe('DetailPane with real workspace store', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		workspaceStore.reset();
		authStore.reset();
		authStore.setUser({ id: 'user-1', email: 'user-1@example.com' });
		pendingDeviceLinkStore.reset();
		googleDriveStore.reset();
		linkageCacheService.clearCache();
		mockDesktopHost.listFiles.mockResolvedValue({ files: [] });
		mockDesktopHost.discoverBackupFolders.mockResolvedValue([]);
		mockDesktopHost.loadAssetFiles.mockResolvedValue({ success: true, data: [] });
		mockDesktopHost.getNextDisplayId.mockResolvedValue(42);
		mockDesktopHost.parseDtxFiles.mockResolvedValue({ bpm: 120, artist: 'Artist', levels: [] });
		mockDesktopHost.simfileDriveBackup.mockResolvedValue(null);
		mockDesktopHost.onGoogleDriveUploadProgress.mockResolvedValue(vi.fn());
		mockDesktopHost.setWorkspaceSongLink.mockResolvedValue(undefined);
		mockDesktopHost.setWorkspaceSongLinkIfCurrent.mockResolvedValue('set');
		mockDesktopHost.removeWorkspaceSongLink.mockResolvedValue('removed');
		mockDesktopHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockDesktopHost.openAccountDriveSettings.mockResolvedValue(undefined);
		mockDesktopHost.openExternalUrl.mockResolvedValue(undefined);
		mockDesktopHost.uploadSongZipToGoogleDrive.mockResolvedValue({ success: true });
		mockDesktopHost.cancelGoogleDriveUpload.mockResolvedValue(true);
	});

	afterEach(() => {
		cleanup();
	});

	it('loads an id-only selection model into both the tree and selected song', async () => {
		const modelPending = deferred<{ success: boolean; cloudSongData: unknown }>();
		const model = { ...makeLinkedSimFile(), title: 'Restored Song' };
		mockDesktopHost.fetchCloudSong.mockReturnValue(modelPending.promise);
		const song = makeNode('TestSong', '/test/TestSong', {
			linkedSimFileId: 'sim-1',
			linkedSimFile: null
		});
		workspaceStore.setPath('/ws');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(mockDesktopHost.fetchCloudSong).toHaveBeenCalledWith('sim-1');
		});
		expect(await screen.findByText(/Loading linked song details/i)).toBeInTheDocument();

		modelPending.resolve({ success: true, cloudSongData: model });
		await waitFor(() => {
			expect(get(workspaceStore).selectedSong?.linkedSimFile).toMatchObject({
				title: 'Restored Song'
			});
		});
		expect(get(workspaceStore).treeStructure[0].linkedSimFile).toMatchObject({
			title: 'Restored Song'
		});
		expect(
			await screen.findByRole('button', { name: /Upload ZIP to Drive/i })
		).toBeInTheDocument();
		expect(screen.queryByText(/Loading linked song details/i)).not.toBeInTheDocument();
	});

	it('aborts draft create when a catalog link is restored while parsing', async () => {
		const parsePending = deferred<{ bpm: number; artist: string; levels: unknown[] }>();
		mockDesktopHost.parseDtxFiles.mockReturnValue(parsePending.promise);
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		mockDesktopHost.createSimfileRecord.mockResolvedValue({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(mockDesktopHost.parseDtxFiles).toHaveBeenCalledWith('/test/TestSong');
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});

		workspaceStore.applySongLinkIds({ '/test/TestSong': 'existing-9' }, new Map());
		await waitFor(() => {
			expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		});
		parsePending.resolve({ bpm: 120, artist: 'Artist', levels: [] });
		await save;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockDesktopHost.createSimfileRecord).not.toHaveBeenCalled();
		expect(mockDesktopHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeUndefined();
	});

	it('aborts linked-draft create when a catalog link is restored while parsing', async () => {
		const parsePending = deferred<{ bpm: number; artist: string; levels: unknown[] }>();
		mockDesktopHost.parseDtxFiles.mockReturnValue(parsePending.promise);
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		mockDesktopHost.createLinkedDraft.mockResolvedValue({
			success: true,
			simfileId: 'new-1',
			data: { ...makeLinkedSimFile(), id: 'new-1' }
		});
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.setDriveCandidates(
			[
				{
					path: '/test/TestSong',
					name: 'TestSong',
					status: 'UNIQUE',
					folderId: 'folder-9',
					folderName: 'TestSong',
					linkedSimfileId: null,
					candidates: [],
					candidateSimfileId: null,
					conflictSimfileId: null
				}
			],
			1
		);
		workspaceStore.selectSong(song);
		render(DetailPane);

		const createButton = await screen.findByRole('button', {
			name: /Create catalog draft for this folder/i
		});
		await fireEvent.click(createButton);
		await waitFor(() => {
			expect(mockDesktopHost.parseDtxFiles).toHaveBeenCalledWith('/test/TestSong');
		});

		workspaceStore.applySongLinkIds({ '/test/TestSong': 'existing-9' }, new Map());
		await waitFor(() => {
			expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		});
		parsePending.resolve({ bpm: 120, artist: 'Artist', levels: [] });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockDesktopHost.createLinkedDraft).not.toHaveBeenCalled();
		expect(mockDesktopHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(mockDesktopHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeUndefined();
	});

	it('preserves a catalog link restored while a create response is in flight', async () => {
		const createPending = deferred<{ success: boolean; simfileId: string; data: unknown }>();
		mockDesktopHost.createSimfileRecord.mockReturnValue(createPending.promise);
		mockStatefulDeviceLinks();
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.createSimfileRecord).toHaveBeenCalled();
		});

		await confirmRestoredLink('/test/TestSong', 'existing-9');
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		createPending.resolve({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		await save;
		await waitFor(() => {
			expect(screen.getByText(/simfile 73/)).toBeInTheDocument();
		});

		expect(
			mockDesktopHost.setWorkspaceSongLinkIfCurrent.mock.calls.filter(
				(call) => call[1] === '73'
			)
		).toHaveLength(0);
		expect(mockDesktopHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('existing-9');
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeUndefined();
	});

	it('a pending-create retry cannot overwrite a restored catalog link', async () => {
		mockStatefulDeviceLinks();
		mockDesktopHost.setWorkspaceSongLinkIfCurrent.mockImplementationOnce(async () => {
			throw new Error('disk full');
		});
		mockDesktopHost.createSimfileRecord.mockResolvedValue({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		await getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		const retryButton = await screen.findByRole('button', {
			name: /Link existing song on this device/i
		});

		await confirmRestoredLink('/test/TestSong', 'existing-9');
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		await fireEvent.click(retryButton);
		await waitFor(() => {
			expect(
				pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')?.error
			).toContain('simfile 73');
		});

		expect(
			mockDesktopHost.setWorkspaceSongLinkIfCurrent.mock.calls.filter(
				(call) => call[1] === '73'
			)
		).toHaveLength(1);
		expect(mockDesktopHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('existing-9');
		const pending = pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong');
		expect(pending?.simfileId).toBe('73');
		expect(pending?.error).toContain('simfile 73');
		expect(await screen.findByText(/simfile 73/)).toBeInTheDocument();
	});

	it('does not surface a create conflict after the initiating account changes', async () => {
		const createPending = deferred<{ success: boolean; simfileId: string; data: unknown }>();
		mockDesktopHost.createSimfileRecord.mockReturnValue(createPending.promise);
		mockStatefulDeviceLinks();
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.createSimfileRecord).toHaveBeenCalled();
		});

		await confirmRestoredLink('/test/TestSong', 'existing-9');
		authStore.setUser({ id: 'user-2', email: 'user-2@example.com' });
		createPending.resolve({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		await save;
		await waitFor(() => {
			expect(mockDesktopHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
				'/test/TestSong',
				'73',
				'user-1',
				'/ws-1'
			);
		});

		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeDefined();
		expect(pendingDeviceLinkStore.getFor('user-2', '/ws-1', '/test/TestSong')).toBeUndefined();
		expect(screen.queryByText(/simfile 73/)).not.toBeInTheDocument();
	});

	it('preserves a catalog link restored while a linked-draft response is in flight', async () => {
		const createPending = deferred<{ success: boolean; simfileId: string; data: unknown }>();
		mockDesktopHost.createLinkedDraft.mockReturnValue(createPending.promise);
		mockStatefulDeviceLinks();
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.setDriveCandidates(
			[
				{
					path: '/test/TestSong',
					name: 'TestSong',
					status: 'UNIQUE',
					folderId: 'folder-9',
					folderName: 'TestSong',
					linkedSimfileId: null,
					candidates: [],
					candidateSimfileId: null,
					conflictSimfileId: null
				}
			],
			1
		);
		workspaceStore.selectSong(song);
		render(DetailPane);

		const createButton = await screen.findByRole('button', {
			name: /Create catalog draft for this folder/i
		});
		await fireEvent.click(createButton);
		await waitFor(() => {
			expect(mockDesktopHost.createLinkedDraft).toHaveBeenCalled();
		});

		await confirmRestoredLink('/test/TestSong', 'existing-9');
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		createPending.resolve({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		await waitFor(() => {
			expect(screen.getByText(/simfile 73/)).toBeInTheDocument();
		});

		expect(
			mockDesktopHost.setWorkspaceSongLinkIfCurrent.mock.calls.filter(
				(call) => call[1] === '73'
			)
		).toHaveLength(0);
		expect(mockDesktopHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('existing-9');
		expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('existing-9');
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeUndefined();
	});

	it('preserves a link restored by read-only discovery while a create response is in flight', async () => {
		const createPending = deferred<{ success: boolean; simfileId: string; data: unknown }>();
		mockDesktopHost.createSimfileRecord.mockReturnValue(createPending.promise);
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		mockDesktopHost.discoverBackupFolders.mockResolvedValue([
			{
				path: '/test/TestSong',
				status: 'UNIQUE',
				folderId: 'folder-9',
				folderName: 'TestSong',
				linkedSimfileId: '9',
				candidates: []
			}
		]);
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.createSimfileRecord).toHaveBeenCalled();
		});

		workspaceService.refreshDriveLinks();
		await waitFor(() => {
			expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('9');
		});
		createPending.resolve({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		await save;

		expect(mockDesktopHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(mockDesktopHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('9');
		expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('9');
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeUndefined();
		expect(await screen.findByText(/simfile 73/)).toBeInTheDocument();
	});

	it('reconciles read-only discovery that lands during the created link device write', async () => {
		const writePending = deferred<'set'>();
		const links = new Map<string, string>();
		mockDesktopHost.readWorkspaceSongLinks.mockImplementation(async (paths: string[]) => {
			const result: Record<string, string> = {};
			for (const path of paths) {
				const simfileId = links.get(path);
				if (simfileId) result[path] = simfileId;
			}
			return result;
		});
		mockDesktopHost.setWorkspaceSongLinkIfCurrent.mockImplementation(
			async (path: string, simfileId: string) => {
				const outcome = await writePending.promise;
				const current = links.get(path);
				if (current && current !== simfileId) return 'changed';
				links.set(path, simfileId);
				return outcome;
			}
		);
		mockDesktopHost.createSimfileRecord.mockResolvedValue({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		mockDesktopHost.discoverBackupFolders.mockResolvedValue([
			{
				path: '/test/TestSong',
				status: 'UNIQUE',
				folderId: 'folder-9',
				folderName: 'TestSong',
				linkedSimfileId: '9',
				candidates: []
			}
		]);
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
				'/test/TestSong',
				'73',
				'user-1',
				'/ws-1'
			);
		});

		workspaceService.refreshDriveLinks();
		await waitFor(() => {
			expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('9');
		});
		writePending.resolve('set');
		await save;
		await waitFor(() => {
			expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('73');
		});
		expect(links.get('/test/TestSong')).toBe('73');
		expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('73');
		expect(screen.queryByText(/different link/)).not.toBeInTheDocument();

		workspaceService.refreshDriveLinks();
		await waitFor(() => {
			expect(mockDesktopHost.discoverBackupFolders).toHaveBeenCalledTimes(2);
		});
		await tick();
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBe('73');
		expect(links.get('/test/TestSong')).toBe('73');
	});

	it('finishes a same-scope draft link commit after details closes', async () => {
		const persistPending = deferred<'set'>();
		mockDesktopHost.setWorkspaceSongLinkIfCurrent.mockReturnValue(persistPending.promise);
		mockDesktopHost.createSimfileRecord.mockResolvedValue({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
				'/test/TestSong',
				'73',
				'user-1',
				'/ws-1'
			);
		});

		workspaceStore.closeSongDetails();
		persistPending.resolve('set');
		await save;

		await waitFor(() => {
			expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBe('73');
		});
		expect(get(workspaceStore).treeStructure[0].linkedSimFile?.id).toBe(73);
	});

	it('does not commit a delayed draft link after details closes and the user logs out', async () => {
		const persistPending = deferred<'set'>();
		mockDesktopHost.setWorkspaceSongLinkIfCurrent.mockReturnValue(persistPending.promise);
		mockDesktopHost.createSimfileRecord.mockResolvedValue({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/ws-1');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
				'/test/TestSong',
				'73',
				'user-1',
				'/ws-1'
			);
		});

		workspaceStore.closeSongDetails();
		authStore.logout();
		workspaceStore.clearWorkspace();
		persistPending.resolve('set');
		await save;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(get(workspaceStore).treeStructure).toEqual([]);
		expect(get(workspaceStore).selectedSong).toBeNull();
		expect(linkageCacheService.getLinkage('/test/TestSong')).toBeNull();
	});

	it('skips the draft upload when details unmounts and the user logs out during listener setup', async () => {
		const listenerPending = deferred<() => void>();
		const unlisten = vi.fn();
		mockDesktopHost.onGoogleDriveUploadProgress.mockReturnValue(listenerPending.promise);
		mockDesktopHost.createSimfileRecord.mockResolvedValue({
			success: true,
			simfileId: '73',
			data: { ...makeLinkedSimFile(73), id: 73 }
		});
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		googleDriveStore.setConnection({ connected: true });
		const song = makeNode('TestSong', '/test/TestSong');
		workspaceStore.setPath('/test');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await waitFor(() => {
			expect(getLastChartDetailProps()?.$$events?.onSave).toBeDefined();
		});
		const save = getLastChartDetailProps()?.$$events?.onSave?.({
			detail: {
				displayId: 42,
				publishDate: '2024-01-01',
				isPublished: false,
				downloadUrl: '',
				videoPreviewUrl: ''
			}
		});
		await waitFor(() => {
			expect(mockDesktopHost.onGoogleDriveUploadProgress).toHaveBeenCalledOnce();
		});

		workspaceStore.closeSongDetails();
		await tick();
		authStore.logout();
		googleDriveStore.reset();
		listenerPending.resolve(unlisten);
		await save;
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockDesktopHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
		expect(get(googleDriveStore).operations).toEqual({});
	});

	it('skips a manual upload when details unmounts and the user logs out during listener setup', async () => {
		const listenerPending = deferred<() => void>();
		const unlisten = vi.fn();
		mockDesktopHost.onGoogleDriveUploadProgress.mockReturnValue(listenerPending.promise);
		mockDesktopHost.fetchCloudSong.mockReturnValue(new Promise(() => {}));
		googleDriveStore.setConnection({ connected: true });
		const song = makeNode('TestSong', '/test/TestSong', {
			linkedSimFile: makeLinkedSimFile(),
			linkedSimFileId: '42',
			containsDtxFiles: true
		});
		workspaceStore.setPath('/test');
		workspaceStore.setTreeStructure([song]);
		workspaceStore.selectSong(song);
		render(DetailPane);

		await fireEvent.click(await screen.findByRole('button', { name: 'Upload ZIP to Drive' }));
		await waitFor(() => {
			expect(mockDesktopHost.onGoogleDriveUploadProgress).toHaveBeenCalledOnce();
		});

		workspaceStore.closeSongDetails();
		await tick();
		authStore.logout();
		googleDriveStore.reset();
		listenerPending.resolve(unlisten);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mockDesktopHost.uploadSongZipToGoogleDrive).not.toHaveBeenCalled();
		expect(get(googleDriveStore).operations).toEqual({});
	});
});
