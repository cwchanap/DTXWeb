import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/svelte';
import { get } from 'svelte/store';
import { workspaceStore, type TreeNode } from '../../stores/workspaceStore';
import { authStore } from '../../stores/authStore';
import { pendingDeviceLinkStore } from '../../stores/pendingDeviceLinkStore';
import { googleDriveStore } from '../../stores/googleDriveStore';

vi.mock('@lucide/svelte');
vi.mock('../CloudSongAutocomplete.svelte', () => ({ default: vi.fn() }));
vi.mock('../CloudSongDetail.svelte', () => ({ default: vi.fn() }));

const { mockDesktopHost } = vi.hoisted(() => ({
	mockDesktopHost: {
		listFiles: vi.fn(),
		readFile: vi.fn(),
		loadAssetFiles: vi.fn(),
		createSimfileRecord: vi.fn(),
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

describe('DetailPane with real workspace store', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		workspaceStore.reset();
		authStore.reset();
		authStore.setUser({ id: 'user-1', email: 'user-1@example.com' });
		pendingDeviceLinkStore.reset();
		googleDriveStore.reset();
		mockDesktopHost.listFiles.mockResolvedValue({ files: [] });
		mockDesktopHost.loadAssetFiles.mockResolvedValue({ success: true, data: [] });
		mockDesktopHost.getNextDisplayId.mockResolvedValue(42);
		mockDesktopHost.parseDtxFiles.mockResolvedValue({ bpm: 120, artist: 'Artist', levels: [] });
		mockDesktopHost.simfileDriveBackup.mockResolvedValue(null);
		mockDesktopHost.onGoogleDriveUploadProgress.mockResolvedValue(vi.fn());
		mockDesktopHost.setWorkspaceSongLink.mockResolvedValue(undefined);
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
		expect(pendingDeviceLinkStore.getFor('user-1', '/ws-1', '/test/TestSong')).toBeUndefined();
	});
});
