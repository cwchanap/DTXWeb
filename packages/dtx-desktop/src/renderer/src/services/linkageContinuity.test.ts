import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import { authService } from './authService';
import { linkingService } from './linkingService';
import { linkageCacheService } from './linkageCacheService';
import { authStore } from '../stores/authStore';
import { workspaceStore, type TreeNode } from '../stores/workspaceStore';
import { desktopHost } from './desktopHost';
import type { SimfileModel } from '@dtx/common';

vi.mock('./desktopHost', () => ({
	desktopHost: {
		cancelDeviceAuthorization: vi.fn().mockResolvedValue(false),
		logoutSession: vi.fn().mockResolvedValue(undefined),
		discoverBackupFolders: vi.fn(),
		simfileDriveBackup: vi.fn(),
		linkBackupFolder: vi.fn(),
		unlinkBackupFolder: vi.fn(),
		setWorkspaceSongLink: vi.fn().mockResolvedValue(undefined),
		removeWorkspaceSongLink: vi.fn().mockResolvedValue('removed')
	}
}));

vi.mock('./sessionStorage', () => ({
	storeSessionData: vi.fn(),
	getStoredSessionData: vi.fn(),
	clearStoredSessionData: vi.fn(),
	validateSession: vi.fn().mockResolvedValue('valid')
}));

vi.mock('./simFileService', () => ({
	simFileService: {
		clearCache: vi.fn(),
		invalidateInFlightFetches: vi.fn(),
		fetchUserSimFiles: vi.fn()
	}
}));

vi.mock('./googleDriveService', () => ({
	googleDriveService: { refreshConnection: vi.fn().mockResolvedValue(undefined) }
}));

const host = vi.mocked(desktopHost, true);

const modelA = {
	id: 'sim-a',
	title: 'Song A',
	artist: 'Artist',
	bpm: 120
} as unknown as SimfileModel;

const node: TreeNode = {
	name: 'SongA',
	path: '/ws/SongA',
	isExpanded: false,
	isLoading: false,
	children: [],
	hasChildren: false,
	containsDtxFiles: true,
	songTitle: 'Song A',
	linkedSimFileId: 'sim-a',
	linkedSimFile: modelA
};

const unlinkedNode: TreeNode = { ...node, linkedSimFileId: null, linkedSimFile: null };

const uniqueResult = {
	path: 'SongA',
	status: 'UNIQUE',
	folderId: 'folder-a',
	folderName: 'SongA',
	linkedSimfileId: null,
	candidates: []
};

describe('linkage continuity across logout + different-user login', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		localStorage.clear();
		authStore.reset();
		workspaceStore.reset();
		vi.mocked(desktopHost.cancelDeviceAuthorization).mockResolvedValue(false);
		vi.mocked(desktopHost.logoutSession).mockResolvedValue(undefined);
		vi.mocked(desktopHost.setWorkspaceSongLink).mockResolvedValue(undefined);
	});

	it('retains v2 data through logout, then gates it for the next user', async () => {
		// User A session with a linked song and a v2 display entry.
		authStore.setUser({ id: 'user-a', email: 'a@example.com', name: 'A' });
		workspaceStore.setPath('/ws');
		workspaceStore.setTreeStructure([node]);
		workspaceStore.selectSong(node);
		linkageCacheService.saveLinkage(node.path, 'sim-a', modelA);

		await authService.logout();

		// In-memory links cleared — including the still-mounted selection's
		// cloud identity — but the disposable v2 entry survives logout
		// (candidate-only), and no native link was removed.
		expect(get(workspaceStore).treeStructure[0].linkedSimFileId).toBeNull();
		expect(get(workspaceStore).selectedSong?.linkedSimFileId).toBeNull();
		expect(get(workspaceStore).selectedSong?.linkedSimFile).toBeNull();
		expect(linkageCacheService.getLinkage(node.path)?.linkedSimFileId).toBe('sim-a');
		expect(desktopHost.removeWorkspaceSongLink).not.toHaveBeenCalled();

		// A different user signs in on the same device/workspace.
		authStore.setUser({ id: 'user-b', email: 'b@example.com', name: 'B' });
		workspaceStore.setTreeStructure([unlinkedNode]);

		// Discovery sees the retained v2 id as a candidate, but the server
		// owner-validation rejects it for user B: not confirmable.
		host.discoverBackupFolders.mockResolvedValue([uniqueResult] as never);
		host.simfileDriveBackup.mockRejectedValue(new Error('FORBIDDEN'));
		const rejected = await linkingService.discoverCandidates([unlinkedNode], () => true);
		expect(rejected).not.toBeNull();
		expect(rejected![0].candidateSimfileId).toBeNull();
		expect(linkingService.isBatchConfirmable(rejected![0])).toBe(false);

		// If the retained id IS owned by the signed-in user, the same
		// candidate validates and becomes confirmable.
		host.simfileDriveBackup.mockResolvedValue(null);
		const accepted = await linkingService.discoverCandidates([unlinkedNode], () => true);
		expect(accepted![0].candidateSimfileId).toBe('sim-a');
		expect(linkingService.isBatchConfirmable(accepted![0])).toBe(true);
	});
});
