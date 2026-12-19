import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { linkingService, parseDriveFolderIdOrUrl, tryBeginLinkOperation } from './linkingService';
import {
	workspaceStore,
	type DriveLinkCandidate,
	type DriveRestoreCandidate,
	type TreeNode
} from '../stores/workspaceStore';
import { desktopHost } from './desktopHost';
import { linkageCacheService } from './linkageCacheService';
import type { DriveBackupDiscoveryResult } from '$lib/lib/generated/native-api-contracts';

const mockScope = vi.hoisted(() => {
	const listeners: Array<() => void> = [];
	return {
		userId: 'user-1',
		path: '/ws',
		subWorkspace: null as string | null,
		treeStructure: [] as TreeNode[],
		// Undefined by default: the candidate-store recheck is skipped
		// unless a test opts in with a real candidate list.
		driveCandidates: undefined as DriveLinkCandidate[] | undefined,
		listeners,
		emit: () => listeners.forEach((fire) => fire())
	};
});

vi.mock('../stores/workspaceStore', () => ({
	workspaceStore: {
		subscribe: vi.fn(
			(
				cb: (s: {
					path: string;
					currentSubWorkspace: string | null;
					treeStructure: TreeNode[];
					driveCandidates?: DriveLinkCandidate[];
				}) => void
			) => {
				const fire = () =>
					cb({
						path: mockScope.path,
						currentSubWorkspace: mockScope.subWorkspace,
						treeStructure: mockScope.treeStructure,
						driveCandidates: mockScope.driveCandidates
					});
				fire();
				mockScope.listeners.push(fire);
				return vi.fn();
			}
		),
		applySongLinkIds: vi.fn(),
		removeDriveCandidate: vi.fn(),
		bumpDriveLinkMutationSeq: vi.fn(),
		unlinkSimFileFromFolder: vi.fn(),
		setDriveCandidates: vi.fn(),
		clearDriveCandidates: vi.fn(),
		setDriveRestoreCandidates: vi.fn()
	}
}));

vi.mock('../stores/authStore', () => ({
	authStore: {
		subscribe: vi.fn((cb: (s: { user: { id: string } | null }) => void) => {
			const fire = () => cb({ user: { id: mockScope.userId } });
			fire();
			mockScope.listeners.push(fire);
			return vi.fn();
		})
	}
}));

const mockHost = vi.hoisted(() => ({
	discoverBackupFolders: vi.fn(),
	simfileDriveBackup: vi.fn(),
	linkBackupFolder: vi.fn(),
	unlinkBackupFolder: vi.fn(),
	setWorkspaceSongLink: vi.fn(),
	setWorkspaceSongLinkIfCurrent: vi.fn(),
	setWorkspaceSongLinkIfValue: vi.fn(),
	removeWorkspaceSongLink: vi.fn(),
	readWorkspaceSongLinks: vi.fn()
}));
vi.mock('./desktopHost', () => ({ desktopHost: mockHost }));

vi.mock('../stores/simFileStore', () => ({
	simFileStore: {
		subscribe: vi.fn((cb: (s: unknown) => void) => {
			cb({ userSimFiles: [] });
			return vi.fn();
		})
	}
}));

const makeNode = (overrides: Partial<TreeNode> = {}): TreeNode => ({
	name: 'SongA',
	path: '/ws/SongA',
	isExpanded: false,
	isLoading: false,
	children: [],
	hasChildren: false,
	containsDtxFiles: true,
	songTitle: 'Song A',
	linkedSimFileId: null,
	linkedSimFile: null,
	...overrides
});

const result = (
	overrides: Partial<DriveBackupDiscoveryResult> = {}
): DriveBackupDiscoveryResult => ({
	path: 'SongA',
	status: 'UNIQUE',
	folderId: 'folder-1',
	folderName: 'SongA',
	linkedSimfileId: null,
	candidates: [],
	...overrides
});

describe('linkingService discovery', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockScope.userId = 'user-1';
		mockScope.path = '/ws';
		mockScope.subWorkspace = null;
		mockScope.treeStructure = [];
		mockScope.driveCandidates = undefined;
		// Per-test opt-in: provenance tests resolve native device links;
		// the default (undefined) exercises the shown-link fallback.
		mockHost.readWorkspaceSongLinks.mockReset();
		mockHost.setWorkspaceSongLink.mockResolvedValue(undefined);
		mockHost.setWorkspaceSongLinkIfCurrent.mockResolvedValue('set');
		mockHost.setWorkspaceSongLinkIfValue.mockResolvedValue('set');
		mockHost.removeWorkspaceSongLink.mockResolvedValue('removed');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('collects loaded song nodes recursively (incl. subworkspace categories)', () => {
		const child = makeNode({ name: 'Child', path: '/ws/DTXFiles.X/Child' });
		const parent = makeNode({
			name: 'DTXFiles.X',
			path: '/ws/DTXFiles.X',
			containsDtxFiles: false,
			children: [child]
		});
		expect(linkingService.collectLoadedSongNodes([parent])).toEqual([child]);
	});

	it('builds an exact unique candidate preserving the server folder name (NFC/NFD safe)', () => {
		const node = makeNode({});
		const nfdName = 'Café'; // NFD folder name from Drive
		const candidates = linkingService.buildCandidates(
			[node],
			[result({ folderName: nfdName, linkedSimfileId: 'sim-9' })],
			new Map()
		);
		expect(candidates).toHaveLength(1);
		expect(candidates[0].folderName).toBe(nfdName);
		expect(candidates[0].linkedSimfileId).toBe('sim-9');
		expect(linkingService.isBatchConfirmable(candidates[0])).toBe(true);
	});

	it('fresh install: unique folder without any candidate id is NOT batch-confirmable', () => {
		const candidates = linkingService.buildCandidates([makeNode({})], [result()], new Map());
		expect(candidates[0].candidateSimfileId).toBeNull();
		expect(linkingService.isBatchConfirmable(candidates[0])).toBe(false);
	});

	it('v2 cache id becomes a candidate for a unique unlinked folder', () => {
		const node = makeNode({});
		const candidates = linkingService.buildCandidates(
			[node],
			[result()],
			new Map([['/ws/SongA', 'sim-v2']])
		);
		expect(candidates[0].candidateSimfileId).toBe('sim-v2');
		expect(linkingService.isBatchConfirmable(candidates[0])).toBe(true);
	});

	it('durable device id wins over a stale v2 candidate (discovery precedence)', () => {
		const node = makeNode({ linkedSimFileId: 'sim-device' });
		const candidates = linkingService.buildCandidates(
			[node],
			[result()],
			new Map([['/ws/SongA', 'sim-stale-v2']])
		);
		expect(candidates[0].candidateSimfileId).toBe('sim-device');
	});

	it('flags a conflicting local association instead of overwriting it', () => {
		const node = makeNode({ linkedSimFileId: 'sim-local' });
		const candidates = linkingService.buildCandidates(
			[node],
			[result({ linkedSimfileId: 'sim-server' })],
			new Map()
		);
		expect(candidates[0].conflictSimfileId).toBe('sim-local');
		expect(linkingService.isBatchConfirmable(candidates[0])).toBe(false);
	});

	it('ambiguous and missing results are never batch-confirmable', () => {
		const nodes = [makeNode({}), makeNode({ name: 'B', path: '/ws/B' })];
		const candidates = linkingService.buildCandidates(
			nodes,
			[
				result({
					status: 'AMBIGUOUS',
					folderId: null,
					folderName: null,
					candidates: [{ folderId: 'f1', folderName: 'SongA', linkedSimfileId: 'sim-1' }]
				}),
				result({ status: 'MISSING', folderId: null, folderName: null })
			],
			new Map()
		);
		expect(candidates.map((c) => linkingService.isBatchConfirmable(c))).toEqual([false, false]);
	});

	it('overlapping same-scope discoveries are latest-wins', async () => {
		let resolveFirst!: (value: typeof rows) => void;
		let resolveSecond!: (value: typeof rows) => void;
		const rows = [result({ linkedSimfileId: 'sim-1' })];
		mockHost.discoverBackupFolders
			.mockReturnValueOnce(
				new Promise<typeof rows>((resolve) => {
					resolveFirst = resolve;
				})
			)
			.mockReturnValueOnce(
				new Promise<typeof rows>((resolve) => {
					resolveSecond = resolve;
				})
			);
		const node = makeNode({});
		const first = linkingService.discoverCandidates([node], () => true);
		const second = linkingService.discoverCandidates([node], () => true);
		// Newer request completes first; its result is the one that applies.
		resolveSecond(rows);
		await expect(second).resolves.toHaveLength(1);
		resolveFirst(rows);
		// The older response reports the DISTINCT stale outcome even though
		// the scope never changed (callers must not treat it as failure).
		await expect(first).resolves.toBe('stale');
	});

	it('a superseded discovery rejection reports stale, never failure', async () => {
		let rejectFirst!: (error: Error) => void;
		let resolveSecond!: (value: typeof rows) => void;
		const rows = [result({ linkedSimfileId: 'sim-1' })];
		mockHost.discoverBackupFolders
			.mockReturnValueOnce(
				new Promise<typeof rows>((_resolve, reject) => {
					rejectFirst = reject;
				})
			)
			.mockReturnValueOnce(
				new Promise<typeof rows>((resolve) => {
					resolveSecond = resolve;
				})
			);
		const first = linkingService.discoverCandidates([makeNode({})], () => true);
		const second = linkingService.discoverCandidates([makeNode({})], () => true);
		let secondSettled = false;
		void second.then(() => {
			secondSettled = true;
		});
		const scopeGeneration = linkingService.captureGeneration();
		// Reject the OLDER request while the newer one is still in flight:
		// this is the raced window where a `null` outcome would trigger the
		// caller's restore fallback and cancel the newer discovery.
		rejectFirst(new Error('network down'));
		await expect(first).resolves.toBe('stale');
		// The stale rejection must not settle the newer request, bump any
		// generation, or surface as a failure (`null`) that fires fallback.
		expect(secondSettled).toBe(false);
		expect(linkingService.isGenerationCurrent(scopeGeneration)).toBe(true);
		resolveSecond(rows);
		await expect(second).resolves.toHaveLength(1);
	});

	it('an A→B→A switch discards the older request even with no new request', async () => {
		let resolveRequest!: (value: typeof rows) => void;
		const rows = [result({ linkedSimfileId: 'sim-1' })];
		mockHost.discoverBackupFolders.mockReturnValueOnce(
			new Promise<typeof rows>((resolve) => {
				resolveRequest = resolve;
			})
		);
		const pending = linkingService.discoverCandidates([makeNode({})], () => true);
		// Leave and return to the same values while the request is pending.
		mockScope.userId = 'user-2';
		mockScope.emit();
		mockScope.userId = 'user-1';
		mockScope.emit();
		resolveRequest(rows);
		await expect(pending).resolves.toBe('stale');
	});

	it('discoverCandidates owner-validates v2 candidates and drops wrong-account ids', async () => {
		const node = makeNode({});
		mockHost.discoverBackupFolders.mockResolvedValue([result()]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-foreign',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-foreign' } as never
		});
		mockHost.simfileDriveBackup.mockRejectedValue(new Error('FORBIDDEN'));

		const candidates = await linkingService.discoverCandidates([node], () => true);
		expect(candidates).not.toBeNull();
		expect(candidates![0].candidateSimfileId).toBeNull();
	});

	it('discoverCandidates keeps a v2 candidate the server confirms as owned', async () => {
		const node = makeNode({});
		mockHost.discoverBackupFolders.mockResolvedValue([result()]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-own',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-own' } as never
		});
		mockHost.simfileDriveBackup.mockResolvedValue(null);

		const candidates = await linkingService.discoverCandidates([node], () => true);
		expect(candidates![0].candidateSimfileId).toBe('sim-own');
	});

	it('discover treats a server-restored tree link as absent, not a device conflict', async () => {
		// The shown link exists only in memory (restored from the server
		// by an earlier discovery); native song_links has no entry. When
		// the server link has since changed, that is NOT a device
		// conflict requiring explicit resolution.
		const node = makeNode({ linkedSimFileId: 'sim-restored' });
		mockHost.discoverBackupFolders.mockResolvedValue([
			result({ linkedSimfileId: 'sim-server' })
		]);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});

		const candidates = await linkingService.discoverCandidates([node], () => true);
		expect(candidates![0].conflictSimfileId).toBeNull();
		expect(candidates![0].linkedSimfileId).toBe('sim-server');
	});

	it('discover does not use a server-restored tree link as the device candidate id', async () => {
		const node = makeNode({ linkedSimFileId: 'sim-restored' });
		mockHost.discoverBackupFolders.mockResolvedValue([result()]);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-v2',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-v2' } as never
		});
		mockHost.simfileDriveBackup.mockResolvedValue(null);

		const candidates = await linkingService.discoverCandidates([node], () => true);
		// Native device links are empty, so the owner-validated v2 id is
		// the candidate — not the in-memory restored id.
		expect(candidates![0].candidateSimfileId).toBe('sim-v2');
	});

	it('discover owner-validates in parallel and caches successes across discoveries', async () => {
		const nodes = [
			makeNode({ name: 'A', path: '/ws/A' }),
			makeNode({ name: 'B', path: '/ws/B' })
		];
		const v2 = new Map([
			['/ws/A', 'sim-cache-a'],
			['/ws/B', 'sim-cache-b']
		]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path: string) =>
				({
					linkedSimFileId: v2.get(path),
					linkedAt: '2026-01-01T00:00:00.000Z',
					cloudSongData: { id: v2.get(path) }
				}) as never
		);
		mockHost.discoverBackupFolders.mockResolvedValue([result(), result({ path: 'B' })]);
		let inFlight = 0;
		let maxInFlight = 0;
		mockHost.simfileDriveBackup.mockImplementation(async () => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight -= 1;
			return null;
		});

		const first = await linkingService.discoverCandidates(nodes, () => true);
		expect(first).toHaveLength(2);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(2);
		expect(maxInFlight).toBe(2);

		// A second discovery over the same tree (next load/expansion)
		// reuses the cached owner validations instead of re-issuing calls.
		const second = await linkingService.discoverCandidates(nodes, () => true);
		expect(second).toHaveLength(2);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(2);
	});

	it('restore collection does not supersede an in-flight discovery', async () => {
		const node = makeNode({});
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue(null as never);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		let resolveDiscover!: (value: DriveBackupDiscoveryResult[]) => void;
		mockHost.discoverBackupFolders.mockReturnValue(
			new Promise<DriveBackupDiscoveryResult[]>((resolve) => {
				resolveDiscover = resolve;
			})
		);

		const pending = linkingService.discoverCandidates([node], () => true);
		// A restore collection spawned meanwhile must not bump the shared
		// discovery generation and silently discard this discovery.
		await linkingService.collectRestoreCandidates([], () => true);
		resolveDiscover([result()]);

		const candidates = await pending;
		expect(candidates).not.toBe('stale');
		expect(candidates).toHaveLength(1);
	});

	it('does not retain an owner validation that resolves after an account switch', async () => {
		const node = makeNode({});
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-race',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-race' } as never
		});
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue([result()]);
		let calls = 0;
		mockHost.simfileDriveBackup.mockImplementation(async () => {
			calls += 1;
			if (calls === 1) {
				// Account switches while the validation read is in flight.
				mockScope.userId = 'user-2';
				mockScope.emit();
			}
			return null;
		});

		const first = await linkingService.discoverCandidates([node], () => true);
		expect(first).toBe('stale');
		mockScope.userId = 'user-1';
		mockScope.emit();

		// The switched-away result was not cached under user-1: switching
		// back re-validates instead of serving the stale entry.
		const second = await linkingService.discoverCandidates([node], () => true);
		expect(second).toHaveLength(1);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(2);
	});

	it('clears cached owner validations when the scope changes', async () => {
		const node = makeNode({});
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-scope',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-scope' } as never
		});
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue([result()]);
		mockHost.simfileDriveBackup.mockResolvedValue(null);

		await linkingService.discoverCandidates([node], () => true);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(1);
		await linkingService.discoverCandidates([node], () => true);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(1);

		// Logout/login (scope change) drops every cached validation.
		linkingService.invalidateOwnerValidationCache();
		await linkingService.discoverCandidates([node], () => true);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(2);

		mockScope.userId = 'user-2';
		mockScope.emit();
		mockScope.userId = 'user-1';
		mockScope.emit();
		await linkingService.discoverCandidates([node], () => true);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(3);
	});

	it('deduplicates a pending owner validation across requests, then serves the settled result from cache', async () => {
		linkingService.invalidateOwnerValidationCache();
		const node = makeNode({ name: 'A', path: '/ws/A' });
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-dedup',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-dedup' } as never
		});
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue([result({ path: 'A' })]);
		let resolveValidation!: (value: unknown) => void;
		mockHost.simfileDriveBackup.mockReturnValue(
			new Promise<unknown>((resolve) => {
				resolveValidation = resolve;
			}) as never
		);

		// A restore collection and a discovery validate the same
		// owner+simfile concurrently: the second joins the first's pending
		// entry as another waiter instead of issuing a second read — one
		// IPC total while any waiter is still relevant. (A second
		// DISCOVERY would supersede the first via the request generation;
		// collection and discovery track independent tokens.)
		const collecting = linkingService.collectRestoreCandidates([node], () => true);
		const discovering = linkingService.discoverCandidates([node], () => true);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(1));

		resolveValidation(null);
		const collected = await collecting;
		const discovered = await discovering;
		expect(collected).toHaveLength(1);
		expect(discovered).not.toBe('stale');
		expect(discovered).not.toBeNull();

		// Once settled, the cached success answers later validations with
		// no further IPC — the dropped relevance closures are never
		// consulted again.
		const recollected = await linkingService.collectRestoreCandidates([node], () => true);
		expect(recollected).toHaveLength(1);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(1);
	});

	it('evicts a settled failed validation before releasing its slot so a fresh caller retries', async () => {
		linkingService.invalidateOwnerValidationCache();
		const pendingBySimfile = new Map<string, (value: unknown) => void>();
		const linkageByPath = new Map<string, { linkedSimFileId: string }>();
		for (const name of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'X', 'Y']) {
			linkageByPath.set(`/ws/${name}`, {
				linkedSimFileId:
					name === 'X' ? 'sim-x' : name === 'Y' ? 'sim-y' : `sim-${name.toLowerCase()}`
			});
		}
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path) => (linkageByPath.get(path) ?? null) as never
		);
		const freshXNode = makeNode({ name: 'X', path: '/ws/X', linkedSimFileId: null });
		let freshCollection: Promise<DriveRestoreCandidate[] | null> | null = null;
		mockHost.simfileDriveBackup.mockImplementation((simfileId: string) => {
			if (simfileId === 'sim-x') return Promise.resolve(null);
			if (simfileId === 'sim-y') {
				// Runs synchronously inside the slot-release microtask gap:
				// start a fresh collection for the same simfile X before the
				// failed X entry's cleanup would otherwise run.
				freshCollection = linkingService.collectRestoreCandidates([freshXNode], () => true);
				return new Promise((resolve) => pendingBySimfile.set('sim-y', resolve));
			}
			return new Promise((resolve) => pendingBySimfile.set(simfileId, resolve));
		});
		const nodesA = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((name) =>
			makeNode({ name, path: `/ws/${name}`, linkedSimFileId: null })
		);
		const collectingA = linkingService.collectRestoreCandidates(nodesA, () => true);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6));

		// X queues behind the six in-flight validations; Y queues behind X.
		// Starting Y's collection supersedes X's collection, making X's
		// queued waiter stale when its slot opens.
		const collectingX = linkingService.collectRestoreCandidates(
			[makeNode({ name: 'X', path: '/ws/X', linkedSimFileId: null })],
			() => true
		);
		const collectingY = linkingService.collectRestoreCandidates(
			[makeNode({ name: 'Y', path: '/ws/Y', linkedSimFileId: null })],
			() => true
		);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6);

		// Resolving A1 wakes X: it exits early as stale, releases the slot to
		// Y, and Y's read launches the fresh X collection in that gap.
		pendingBySimfile.get('sim-a1')?.(null);
		await vi.waitFor(() => expect(freshCollection).not.toBeNull());
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledWith('sim-y');

		// Free the remaining slots so the fresh X validation can issue IPC.
		for (const id of ['sim-a2', 'sim-a3', 'sim-a4', 'sim-a5', 'sim-a6', 'sim-y']) {
			pendingBySimfile.get(id)?.(null);
		}
		const offers = await freshCollection!;
		expect(offers).toHaveLength(1);
		expect(offers?.[0].simfileId).toBe('sim-x');
		expect(
			mockHost.simfileDriveBackup.mock.calls.filter(([id]) => id === 'sim-x')
		).toHaveLength(1);
		await collectingA;
		await collectingX;
		await collectingY;
	});

	it('confirmation keys the device write on the native prior, not a server-restored link', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		// Shown tree link is server-restored only; native has no entry.
		// Keying the conditional write on the shown id would miss the
		// absent native entry and save nothing on the device.
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockScope.treeStructure = [makeNode({ linkedSimFileId: 'sim-restored' })];
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-restored' })],
			[result({ folderId: 'folder-new', linkedSimfileId: 'sim-restored' })],
			new Map()
		);

		const ok = await linkingService.confirmCandidate(candidate, 'folder-new', {
			replace: true
		});

		expect(ok).toBe(true);
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-restored',
			null,
			'user-1',
			'/ws'
		);
	});

	it('batch confirmation keys priors on native links, not shown restored links', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockScope.treeStructure = [makeNode({ linkedSimFileId: 'sim-restored' })];
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);

		const outcome = await linkingService.confirmCandidates([candidate], () => true);

		expect(outcome.linked).toEqual(['/ws/SongA']);
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			null,
			'user-1',
			'/ws'
		);
	});

	it('discoverCandidates returns null when discovery fails (wrong account) and writes nothing', async () => {
		mockHost.discoverBackupFolders.mockRejectedValue(new Error('SETUP_REQUIRED'));
		const candidates = await linkingService.discoverCandidates([makeNode({})], () => true);
		expect(candidates).toBeNull();
		expect(mockHost.linkBackupFolder).not.toHaveBeenCalled();
	});

	it('discoverCandidates discards stale results when the view switched mid-flight', async () => {
		mockHost.discoverBackupFolders.mockResolvedValue([result({ linkedSimfileId: 'sim-1' })]);
		let current = true;
		const pending = linkingService.discoverCandidates([makeNode({})], () => current);
		current = false;
		expect(await pending).toBe('stale');
	});

	it('discoverCandidates discards an A→B→A response (identical values, superseded generation)', async () => {
		let resolveDiscovery: (rows: DriveBackupDiscoveryResult[]) => void = () => {};
		mockHost.discoverBackupFolders.mockReturnValue(
			new Promise((resolve) => {
				resolveDiscovery = resolve;
			})
		);
		const pending = linkingService.discoverCandidates([makeNode({})], () => true);
		// Switch to another owner/workspace and back while in flight:
		// every value comparison passes again, the generation must not.
		mockScope.userId = 'user-2';
		mockScope.path = '/ws-b';
		mockScope.emit();
		mockScope.userId = 'user-1';
		mockScope.path = '/ws';
		mockScope.emit();
		resolveDiscovery([result({ linkedSimfileId: 'sim-1' })]);
		expect(await pending).toBe('stale');
	});

	it('confirmCandidates stops an A→B→A batch mid-flight and writes nothing locally', async () => {
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		let resolveLink: (value: { success: boolean }) => void = () => {};
		mockHost.linkBackupFolder.mockReturnValue(
			new Promise((resolve) => {
				resolveLink = resolve;
			})
		);
		const batch = linkingService.confirmCandidates([candidate], () => true);
		mockScope.path = '/ws-b';
		mockScope.emit();
		mockScope.path = '/ws';
		mockScope.emit();
		resolveLink({ success: true });
		const outcome = await batch;
		expect(outcome.stopped).toBe(true);
		expect(outcome.linked).toEqual([]);
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
	});

	it('explicit confirmation links via the server then persists the device link', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		const ok = await linkingService.confirmCandidate(candidate);
		expect(ok).toBe(true);
		expect(mockHost.linkBackupFolder).toHaveBeenCalledWith({
			simfileId: 'sim-9',
			folderId: 'folder-1',
			replace: false
		});
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			null,
			'user-1',
			'/ws'
		);
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).toHaveBeenCalledWith(
			{ '/ws/SongA': 'sim-9' },
			expect.any(Map)
		);
		expect(workspaceStore.removeDriveCandidate).toHaveBeenCalledWith('/ws/SongA');
		// Signals SongDetails to invalidate any cached (confirmed-null)
		// status for the selected song after this server mutation.
		expect(workspaceStore.bumpDriveLinkMutationSeq).toHaveBeenCalledTimes(1);
	});

	it('confirmation preserves a newer manual device association instead of overwriting it', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		// A manual link landed while the server write was in flight: the
		// conditional native write reports the newer association preserved.
		mockHost.setWorkspaceSongLinkIfValue.mockResolvedValueOnce('changed');
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		const ok = await linkingService.confirmCandidate(candidate);
		// The server association landed; only the device write stood down.
		expect(ok).toBe(true);
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			null,
			'user-1',
			'/ws'
		);
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalledWith(
			{ '/ws/SongA': 'sim-9' },
			expect.anything()
		);
		expect(workspaceStore.removeDriveCandidate).toHaveBeenCalledWith('/ws/SongA');
	});

	it('unlink during a pending batch write is refused busy; server link and rediscovery stay coherent', async () => {
		// Batch-start association: device-only link sim-9 in the tree.
		mockScope.treeStructure = [makeNode({ linkedSimFileId: 'sim-9' })];
		let resolveLink!: (value: { success: boolean }) => void;
		mockHost.linkBackupFolder.mockReturnValue(
			new Promise((resolve) => {
				resolveLink = resolve;
			})
		);
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-9' })],
			[result({})],
			new Map()
		);
		const batch = linkingService.confirmCandidates([candidate], () => true);
		await vi.waitFor(() => expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1));

		// Explicit localOnly unlink attempt while the server write is
		// pending: the shared operation guard refuses it before either
		// store changes.
		const unlinkOutcome = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-9' },
			{ localOnly: true }
		);
		expect(unlinkOutcome).toBe('busy');
		expect(mockHost.removeWorkspaceSongLink).not.toHaveBeenCalled();
		expect(mockHost.unlinkBackupFolder).not.toHaveBeenCalled();

		resolveLink({ success: true });
		const outcome = await batch;
		expect(outcome.linked).toEqual(['/ws/SongA']);
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			'sim-9',
			'user-1',
			'/ws'
		);

		// Server truth + subsequent discovery pass: the server
		// association landed and the unlink was refused visibly, so
		// rediscovery restores the same id with no conflict — both
		// stores agree instead of the unlink being silently undone.
		const [rediscovered] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-9' })],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map(),
			new Map([['/ws/SongA', 'sim-9']])
		);
		expect(rediscovered.status).toBe('UNIQUE');
		expect(rediscovered.linkedSimfileId).toBe('sim-9');
		expect(rediscovered.conflictSimfileId).toBeNull();
	});

	it('batch rechecks the candidate store before each write: unlink before its turn is not recreated on the server', async () => {
		const nodes = [
			makeNode({}),
			makeNode({ name: 'B', path: '/ws/B', linkedSimFileId: 'sim-9' })
		];
		const candidates = linkingService.buildCandidates(
			nodes,
			[result({ linkedSimfileId: 'sim-1' }), result({ path: 'B' })],
			new Map()
		);
		mockScope.driveCandidates = [...candidates];
		// Emulate the real store: unlinkDriveFolder's removeDriveCandidate
		// drops the path from the candidate list (the plain mock fn does
		// not mutate the emission).
		workspaceStore.removeDriveCandidate.mockImplementation((path: string) => {
			mockScope.driveCandidates = mockScope.driveCandidates?.filter((c) => c.path !== path);
			mockScope.emit();
		});
		mockHost.linkBackupFolder.mockImplementation(async ({ simfileId }) => {
			if (simfileId === 'sim-1') {
				// While A is pending, the user unlinks B in SongDetails.
				const unlinkOutcome = await linkingService.unlinkDriveFolder(
					{ path: '/ws/B', linkedSimFileId: 'sim-9' },
					{ localOnly: true }
				);
				expect(unlinkOutcome).toBe('removed');
			}
			return { success: true };
		});

		const outcome = await linkingService.confirmCandidates(candidates, () => true);

		expect(outcome).toEqual({ linked: ['/ws/SongA'], failed: ['/ws/B'], stopped: false });
		// Server truth: only A was linked; B's id never reached the server.
		expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1);
		expect(mockHost.linkBackupFolder).toHaveBeenCalledWith({
			simfileId: 'sim-1',
			folderId: 'folder-1',
			replace: false
		});
		// Subsequent discovery pass for B: no server link, no device
		// entry, nothing to restore or batch-confirm.
		const [rediscoveredB] = linkingService.buildCandidates(
			[makeNode({ name: 'B', path: '/ws/B' })],
			[result({ path: 'B' })],
			new Map(),
			new Map([['/ws/B', null]])
		);
		expect(rediscoveredB.linkedSimfileId).toBeNull();
		expect(rediscoveredB.candidateSimfileId).toBeNull();
		expect(linkingService.isBatchConfirmable(rediscoveredB)).toBe(false);
	});

	it('batch rejects a rediscovered row that no longer matches the original folder and target', async () => {
		const nodes = [
			makeNode({ linkedSimFileId: 'sim-1' }),
			makeNode({ name: 'B', path: '/ws/B', linkedSimFileId: 'sim-9' })
		];
		mockScope.treeStructure = nodes;
		mockHost.readWorkspaceSongLinks.mockResolvedValue({
			'/ws/SongA': 'sim-1',
			'/ws/B': 'sim-9'
		});
		const candidates = linkingService.buildCandidates(
			nodes,
			[
				result({ linkedSimfileId: 'sim-1' }),
				result({ path: 'B', folderId: 'folder-b', linkedSimfileId: 'sim-9' })
			],
			new Map()
		);
		mockScope.driveCandidates = [...candidates];
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.linkBackupFolder.mockImplementation(async ({ simfileId }) => {
			if (simfileId === 'sim-1') {
				// B is unlinked while A's write is pending; rediscovery then adds
				// the same path back as an unlinked unique row with no target id.
				const unlinkOutcome = await linkingService.unlinkDriveFolder({
					path: '/ws/B',
					linkedSimFileId: 'sim-9'
				});
				expect(unlinkOutcome).toBe('removed');
				mockScope.driveCandidates = [
					mockScope.driveCandidates![0],
					{
						...candidates[1],
						linkedSimfileId: null,
						candidateSimfileId: null,
						conflictSimfileId: null
					}
				];
			}
			return { success: true };
		});

		const outcome = await linkingService.confirmCandidates(candidates, () => true);

		expect(outcome).toEqual({ linked: ['/ws/SongA'], failed: ['/ws/B'], stopped: false });
		expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1);
		expect(mockHost.linkBackupFolder).toHaveBeenCalledWith({
			simfileId: 'sim-1',
			folderId: 'folder-1',
			replace: false
		});
	});

	it('single confirmation captures the device association at entry', async () => {
		mockScope.treeStructure = [makeNode({ linkedSimFileId: 'sim-9' })];
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-9' })],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		await linkingService.confirmCandidate(candidate);
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			'sim-9',
			'user-1',
			'/ws'
		);
	});

	it('failed confirmation keeps the candidate, writes no device link, and surfaces the server error', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({
			success: false,
			error: 'Backup folder is already linked to another simfile',
			code: 'CONFLICT',
			existingSimfileId: 'sim-other'
		});
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		await expect(linkingService.confirmCandidate(candidate)).rejects.toThrow(
			/already linked to another simfile \(simfile sim-other\)/
		);
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('server failure after a scope switch is suppressed, not surfaced', async () => {
		mockHost.linkBackupFolder.mockImplementation(async () => {
			mockScope.userId = 'user-2';
			return {
				success: false,
				error: 'Backup folder is not available under the current Drive backup root'
			};
		});
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		await expect(linkingService.confirmCandidate(candidate)).resolves.toBe(false);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
	});

	it('explicit relink passes replace:true to the server contract', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-9' })],
			[result({ folderId: 'folder-new', linkedSimfileId: 'sim-9' })],
			new Map()
		);
		const stale = { ...candidate, conflictSimfileId: 'sim-9' };
		expect(await linkingService.confirmCandidate(stale, 'folder-new', { replace: true })).toBe(
			true
		);
		expect(mockHost.linkBackupFolder).toHaveBeenCalledWith({
			simfileId: 'sim-9',
			folderId: 'folder-new',
			replace: true
		});
	});

	it('confirmCandidates only confirms batch-confirmable rows', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		const nodes = [makeNode({}), makeNode({ name: 'B', path: '/ws/B' })];
		const candidates = linkingService.buildCandidates(
			nodes,
			[
				result({ linkedSimfileId: 'sim-1' }),
				result({ path: 'B', status: 'MISSING', folderId: null, folderName: null })
			],
			new Map()
		);
		const outcome = await linkingService.confirmCandidates(candidates);
		expect(outcome).toEqual({ linked: ['/ws/SongA'], failed: [], stopped: false });
		expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1);
	});

	it('batch rejects a candidate whose target disagrees with the device association', async () => {
		// Candidate discovered before a manual catalog link changed the
		// device association to sim-manual.
		const candidate = linkingService.buildCandidates(
			[makeNode({})],
			[result()],
			new Map([['/ws/SongA', 'sim-stale']])
		)[0];
		mockScope.treeStructure = [makeNode({ linkedSimFileId: 'sim-manual' })];
		mockHost.readWorkspaceSongLinks.mockResolvedValue({ '/ws/SongA': 'sim-manual' });
		const outcome = await linkingService.confirmCandidates([candidate], () => true);
		expect(outcome).toEqual({ linked: [], failed: ['/ws/SongA'], stopped: false });
		expect(mockHost.linkBackupFolder).not.toHaveBeenCalled();
		expect(mockHost.setWorkspaceSongLinkIfValue).not.toHaveBeenCalled();
	});

	it('unlink clears the local association only after server success', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('removed');
		expect(mockHost.unlinkBackupFolder).toHaveBeenCalledWith('sim-9');
		expect(mockHost.removeWorkspaceSongLink).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			'user-1',
			'/ws'
		);
		expect(workspaceStore.unlinkSimFileFromFolder).toHaveBeenCalledWith('/ws/SongA', 'sim-9');
	});

	it('server unlink failure is reported distinctly and retains the local link', async () => {
		mockHost.unlinkBackupFolder.mockRejectedValue(new Error('network'));
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('server-failed');
		expect(mockHost.removeWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
	});

	it.each([['FORBIDDEN: Forbidden'], ['NOT_FOUND: Simfile not found']])(
		'definitive server unlink failure (%s) falls back to device-only removal',
		async (message) => {
			mockHost.unlinkBackupFolder.mockRejectedValue(new Error(message));
			const ok = await linkingService.unlinkDriveFolder({
				path: '/ws/SongA',
				linkedSimFileId: 'sim-foreign'
			});
			expect(ok).toBe('removed');
			expect(mockHost.unlinkBackupFolder).toHaveBeenCalledWith('sim-foreign');
			expect(mockHost.removeWorkspaceSongLink).toHaveBeenCalledWith(
				'/ws/SongA',
				'sim-foreign',
				'user-1',
				'/ws'
			);
			expect(workspaceStore.unlinkSimFileFromFolder).toHaveBeenCalledWith(
				'/ws/SongA',
				'sim-foreign'
			);
		}
	);

	it('device removal failure after server success is reported distinctly', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.removeWorkspaceSongLink.mockRejectedValue(new Error('disk full'));
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('device-failed');
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('race: association changed during unlink — outcome changed keeps in-memory link', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		// Native conditional remove reports the entry now points elsewhere.
		mockHost.removeWorkspaceSongLink.mockResolvedValue('changed');
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('changed');
		expect(mockHost.removeWorkspaceSongLink).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			'user-1',
			'/ws'
		);
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
	});

	it('absent native entry (server-restored link) reconciles the tree after unlink', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.removeWorkspaceSongLink.mockResolvedValue('absent');
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('absent');
		// Absent ≠ changed: the stale in-memory link is cleared (matching id).
		expect(workspaceStore.unlinkSimFileFromFolder).toHaveBeenCalledWith('/ws/SongA', 'sim-9');
	});

	it('batch stops when the guard goes stale during the first candidate', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		const nodes = [makeNode({}), makeNode({ name: 'B', path: '/ws/B' })];
		const candidates = linkingService.buildCandidates(
			nodes,
			[result({ linkedSimfileId: 'sim-1' }), result({ path: 'B', linkedSimfileId: 'sim-2' })],
			new Map()
		);
		// True for the loop-top check, false from then on: the first
		// candidate's pre-server-write recheck (after the device-prior
		// capture) rejects it before any server or local write.
		const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		const outcome = await linkingService.confirmCandidates(candidates, isCurrent);
		expect(outcome).toEqual({ linked: [], failed: ['/ws/SongA'], stopped: true });
		expect(mockHost.linkBackupFolder).not.toHaveBeenCalled();
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
	});

	it('batch: switch DURING a pending server request → no native write, no store update, stops', async () => {
		let resolveLink!: (value: { success: boolean }) => void;
		mockHost.linkBackupFolder.mockReturnValue(
			new Promise((resolve) => {
				resolveLink = resolve;
			})
		);
		const nodes = [makeNode({}), makeNode({ name: 'B', path: '/ws/B' })];
		const candidates = linkingService.buildCandidates(
			nodes,
			[result({ linkedSimfileId: 'sim-1' }), result({ path: 'B', linkedSimfileId: 'sim-2' })],
			new Map()
		);
		let current = true;
		const batch = linkingService.confirmCandidates(candidates, () => current);
		// Server request for the first candidate is now pending; flip context.
		await vi.waitFor(() => expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1));
		current = false;
		resolveLink({ success: true });
		const outcome = await batch;
		expect(outcome.stopped).toBe(true);
		expect(outcome.linked).toEqual([]);
		// The stale candidate produced NEITHER the native write NOR store
		// updates, and the second candidate was never attempted.
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1);
	});

	it('retainLocal keeps the R2-only device link after server unlink', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-9' },
			{ retainLocal: true }
		);
		expect(ok).toBe('retained');
		// The scoped device id is persisted BEFORE retention is reported,
		// so a server-restored in-memory link survives reload as R2-only.
		expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			'user-1',
			'/ws'
		);
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(mockHost.removeWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).toHaveBeenCalledWith('/ws/SongA');
	});

	it('retainLocal stops before the device write when the server record is missing', async () => {
		mockHost.unlinkBackupFolder.mockRejectedValue(new Error('NOT_FOUND: Simfile not found'));
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-deleted' },
			{ retainLocal: true }
		);
		expect(ok).toBe('missing-record');
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(mockHost.removeWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
	});

	it('retainLocal still applies for a non-owned but existing server record', async () => {
		mockHost.unlinkBackupFolder.mockRejectedValue(new Error('FORBIDDEN: Forbidden'));
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-foreign' },
			{ retainLocal: true }
		);
		expect(ok).toBe('retained');
		expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-foreign',
			'user-1',
			'/ws'
		);
	});

	it('localOnly retainLocal honors confirmed missing-record evidence before writing', async () => {
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-deleted' },
			{ retainLocal: true, localOnly: true, catalogRecordMissing: true }
		);
		expect(ok).toBe('missing-record');
		expect(mockHost.unlinkBackupFolder).not.toHaveBeenCalled();
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(mockHost.removeWorkspaceSongLink).not.toHaveBeenCalled();
	});

	it('retainLocal preserves a newer association reported changed', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.setWorkspaceSongLinkIfCurrent.mockResolvedValue('changed');
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-9' },
			{ retainLocal: true }
		);
		expect(ok).toBe('changed');
		// The newer association is never overwritten and no state is cleared.
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('retainLocal reports device-failed (not retained) when the device persist fails', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.setWorkspaceSongLinkIfCurrent.mockRejectedValue(new Error('disk full'));
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-9' },
			{ retainLocal: true }
		);
		expect(ok).toBe('device-failed');
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('localOnly unlink removes the device link directly without a server unlink', async () => {
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-9' },
			{ localOnly: true }
		);
		expect(ok).toBe('removed');
		expect(mockHost.unlinkBackupFolder).not.toHaveBeenCalled();
		expect(mockHost.removeWorkspaceSongLink).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-9',
			'user-1',
			'/ws'
		);
	});

	it('switch during server unlink: no native remove and no store update (stale)', async () => {
		mockHost.unlinkBackupFolder.mockImplementation(async () => {
			mockScope.userId = 'user-2';
			return true;
		});
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('stale');
		// The switch is detected immediately after the server await: the new
		// scope's device entry is never touched and no view state changes.
		expect(mockHost.removeWorkspaceSongLink).not.toHaveBeenCalled();
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('switch during native remove: stale suppresses the shared-store mutation', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.removeWorkspaceSongLink.mockImplementation(
			async (_path: string, _id: string, ownerId: string) => {
				// Native remove lands under the initiating scope, then the
				// selection view switches before the response is applied.
				mockScope.userId = 'user-2';
				return ownerId === 'user-1' ? 'removed' : 'changed';
			}
		);
		const ok = await linkingService.unlinkDriveFolder({
			path: '/ws/SongA',
			linkedSimFileId: 'sim-9'
		});
		expect(ok).toBe('stale');
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('switch during retain persist: stale suppresses retention state', async () => {
		mockHost.unlinkBackupFolder.mockResolvedValue(true);
		mockHost.setWorkspaceSongLinkIfCurrent.mockImplementation(async () => {
			mockScope.userId = 'user-2';
			return 'set';
		});
		const ok = await linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-9' },
			{ retainLocal: true }
		);
		expect(ok).toBe('stale');
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
		expect(workspaceStore.unlinkSimFileFromFolder).not.toHaveBeenCalled();
	});

	it('switch during device persist: no store update and the batch stops', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		mockHost.setWorkspaceSongLinkIfValue.mockImplementation(async () => {
			mockScope.userId = 'user-2';
			return 'set';
		});
		const nodes = [makeNode({}), makeNode({ name: 'B', path: '/ws/B' })];
		const candidates = linkingService.buildCandidates(
			nodes,
			[result({ linkedSimfileId: 'sim-1' }), result({ path: 'B', linkedSimfileId: 'sim-2' })],
			new Map()
		);
		const outcome = await linkingService.confirmCandidates(
			candidates,
			() => mockScope.userId === 'user-1'
		);
		expect(outcome.stopped).toBe(true);
		expect(outcome.linked).toEqual([]);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
		expect(mockHost.linkBackupFolder).toHaveBeenCalledTimes(1);
	});

	it('device persist failure surfaces distinctly and applies no store state', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		mockHost.setWorkspaceSongLinkIfValue.mockRejectedValue(new Error('disk full'));
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		await expect(linkingService.confirmCandidate(candidate)).rejects.toThrow(
			'could not be saved on this device'
		);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('device persist rejection after a switch is suppressed, not surfaced as disk failure', async () => {
		mockHost.linkBackupFolder.mockResolvedValue({ success: true });
		mockHost.setWorkspaceSongLinkIfValue.mockImplementation(async () => {
			mockScope.userId = 'user-2';
			throw new Error('Song link was not saved because the account or workspace changed');
		});
		const [candidate] = linkingService.buildCandidates(
			[makeNode({})],
			[result({ linkedSimfileId: 'sim-9' })],
			new Map()
		);
		await expect(linkingService.confirmCandidate(candidate)).resolves.toBe(false);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('confirmCandidate refuses to bypass a conflicting local association', async () => {
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-local' })],
			[result({ linkedSimfileId: 'sim-server' })],
			new Map()
		);
		expect(await linkingService.confirmCandidate(candidate)).toBe(false);
		expect(mockHost.linkBackupFolder).not.toHaveBeenCalled();
	});

	it('resolveConflict with the server link replaces the device link explicitly', async () => {
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-local' })],
			[result({ linkedSimfileId: 'sim-server' })],
			new Map()
		);
		expect(await linkingService.resolveConflict(candidate, true)).toBe('resolved');
		// Conditional write keyed on the conflicted device association:
		// lands only while 'sim-local' is still the device entry.
		expect(mockHost.setWorkspaceSongLinkIfValue).toHaveBeenCalledWith(
			'/ws/SongA',
			'sim-server',
			'sim-local',
			'user-1',
			'/ws'
		);
		expect(workspaceStore.applySongLinkIds).toHaveBeenCalledWith(
			{ '/ws/SongA': 'sim-server' },
			expect.any(Map)
		);
		expect(workspaceStore.removeDriveCandidate).toHaveBeenCalledWith('/ws/SongA');
	});

	it('resolveConflict preserves a newer device association reported changed', async () => {
		mockHost.setWorkspaceSongLinkIfValue.mockResolvedValue('changed');
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-local' })],
			[result({ linkedSimfileId: 'sim-server' })],
			new Map()
		);
		// A newer explicit link landed while the resolution was in flight:
		// the native write refused to overwrite it, so nothing may apply —
		// no store link, and the conflict candidate is kept for rediscovery.
		expect(await linkingService.resolveConflict(candidate, true)).toBe('changed');
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('resolveConflict reports failed when the conditional write rejects', async () => {
		mockHost.setWorkspaceSongLinkIfValue.mockRejectedValue(new Error('disk full'));
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-local' })],
			[result({ linkedSimfileId: 'sim-server' })],
			new Map()
		);
		expect(await linkingService.resolveConflict(candidate, true)).toBe('failed');
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.removeDriveCandidate).not.toHaveBeenCalled();
	});

	it('resolveConflict is refused while another same-path link operation is in flight', async () => {
		const [candidate] = linkingService.buildCandidates(
			[makeNode({ linkedSimFileId: 'sim-local' })],
			[result({ linkedSimfileId: 'sim-server' })],
			new Map()
		);
		// Hold an unlink open on the same path: the shared operation guard
		// must refuse the conflict resolution instead of overlapping writes.
		let releaseUnlink!: (value: string) => void;
		mockHost.removeWorkspaceSongLink.mockReturnValue(
			new Promise<string>((resolve) => {
				releaseUnlink = resolve;
			})
		);
		const unlinkPromise = linkingService.unlinkDriveFolder(
			{ path: '/ws/SongA', linkedSimFileId: 'sim-local' },
			{ localOnly: true }
		);
		expect(await linkingService.resolveConflict(candidate, true)).toBe('busy');
		expect(mockHost.setWorkspaceSongLinkIfValue).not.toHaveBeenCalled();
		releaseUnlink('removed');
		await unlinkPromise;
	});

	it('stops scheduling owner validation once the request goes stale', async () => {
		// Eight candidates exceed the per-batch fanout of six: the first
		// wave stays in flight on deferred IPC while the request goes
		// stale. Queued candidates must never issue validation reads —
		// their result is discarded either way.
		const nodes = Array.from({ length: 8 }, (_, i) =>
			makeNode({ name: `S${i}`, path: `/ws/S${i}` })
		);
		const idsByPath = new Map(nodes.map((n, i) => [n.path, `sim-stale-${i}`]));
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path: string) =>
				({
					linkedSimFileId: idsByPath.get(path),
					linkedAt: '2026-01-01T00:00:00.000Z',
					cloudSongData: { id: idsByPath.get(path) }
				}) as never
		);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue(
			nodes.map((n) => result({ path: n.name }))
		);
		const releases: Array<() => void> = [];
		mockHost.simfileDriveBackup.mockImplementation(
			() =>
				new Promise((resolve) => {
					releases.push(() => resolve(null));
				})
		);

		let current = true;
		const pending = linkingService.discoverCandidates(nodes, () => current);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6));

		current = false;
		releases.splice(0).forEach((release) => release());

		await expect(pending).resolves.toBe('stale');
		// Only the in-flight wave issued reads; the two queued candidates
		// were skipped by the stale gate instead of validating.
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6);
	});

	it('caps owner-validation IPC globally across concurrent fanouts', async () => {
		// A discovery batch and a restore collection run at the same time:
		// their combined demand (8 validations) must share the single
		// global cap of six in-flight reads, not six per batch.
		const discNodes = Array.from({ length: 4 }, (_, i) =>
			makeNode({ name: `D${i}`, path: `/ws/D${i}` })
		);
		const restNodes = Array.from({ length: 4 }, (_, i) =>
			makeNode({ name: `R${i}`, path: `/ws/R${i}` })
		);
		const idsByPath = new Map([
			...discNodes.map((n, i) => [n.path, `sim-cap-d${i}`] as const),
			...restNodes.map((n, i) => [n.path, `sim-cap-r${i}`] as const)
		]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path: string) =>
				({
					linkedSimFileId: idsByPath.get(path),
					linkedAt: '2026-01-01T00:00:00.000Z',
					cloudSongData: { id: idsByPath.get(path) }
				}) as never
		);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue(
			discNodes.map((n) => result({ path: n.name }))
		);
		let inFlight = 0;
		let maxInFlight = 0;
		mockHost.simfileDriveBackup.mockImplementation(async () => {
			inFlight += 1;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 10));
			inFlight -= 1;
			return null;
		});

		const [discovered, restored] = await Promise.all([
			linkingService.discoverCandidates(discNodes, () => true),
			linkingService.collectRestoreCandidates(restNodes, () => true)
		]);

		expect(discovered).toHaveLength(4);
		expect(restored).toHaveLength(4);
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(8);
		// Without the shared semaphore the two six-wide fanouts could run
		// all eight reads concurrently.
		expect(maxInFlight).toBeLessThanOrEqual(6);
		expect(maxInFlight).toBeGreaterThan(1);
	});

	it('does not issue a queued owner validation under a switched account', async () => {
		// A restore collection's six validations fill the global semaphore;
		// a concurrent discovery's single validation queues behind it.
		// The account switch while queued must stop the read from being
		// issued under the new owner.
		const restNodes = Array.from({ length: 6 }, (_, i) =>
			makeNode({ name: `R${i}`, path: `/ws/R${i}` })
		);
		const discNode = makeNode({ name: 'D0', path: '/ws/D0' });
		const idsByPath = new Map([
			...restNodes.map((n, i) => [n.path, `sim-queued-r${i}`] as const),
			[discNode.path, 'sim-queued-d0'] as const
		]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path: string) =>
				({
					linkedSimFileId: idsByPath.get(path),
					linkedAt: '2026-01-01T00:00:00.000Z',
					cloudSongData: { id: idsByPath.get(path) }
				}) as never
		);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue([result({ path: 'D0' })]);
		const releases: Array<() => void> = [];
		mockHost.simfileDriveBackup.mockImplementation(
			() =>
				new Promise((resolve) => {
					releases.push(() => resolve(null));
				})
		);

		const restorePromise = linkingService.collectRestoreCandidates(restNodes, () => true);
		// Let the collection's fanout occupy every semaphore slot.
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6));
		const discoverPromise = linkingService.discoverCandidates([discNode], () => true);
		// Flush microtasks so the discovery's validation reaches its
		// semaphore wait before the account switch.
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));

		mockScope.userId = 'user-2';
		mockScope.emit();
		releases.splice(0).forEach((release) => release());

		await expect(restorePromise).resolves.toBeNull();
		await expect(discoverPromise).resolves.toBe('stale');
		// The queued validation never issued its read under user-2: only
		// the six already in flight under user-1 ran.
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6);
	});

	it('issues no IPC for semaphore-queued validations whose waiters all went stale', async () => {
		// Six restore validations occupy every semaphore slot on deferred
		// IPC; a concurrent discovery's TWO validations queue behind them
		// (separate cache entries). The discovery goes stale while queued —
		// at admission every waiter is irrelevant, so neither read may be
		// issued even though slots free up.
		const restNodes = Array.from({ length: 6 }, (_, i) =>
			makeNode({ name: `Q${i}`, path: `/ws/Q${i}` })
		);
		const discNodes = [
			makeNode({ name: 'QD0', path: '/ws/QD0' }),
			makeNode({ name: 'QD1', path: '/ws/QD1' })
		];
		const idsByPath = new Map([
			...restNodes.map((n, i) => [n.path, `sim-qall-r${i}`] as const),
			[discNodes[0].path, 'sim-qall-d0'] as const,
			[discNodes[1].path, 'sim-qall-d1'] as const
		]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path: string) =>
				({
					linkedSimFileId: idsByPath.get(path),
					linkedAt: '2026-01-01T00:00:00.000Z',
					cloudSongData: { id: idsByPath.get(path) }
				}) as never
		);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockImplementation(async (paths: string[]) =>
			paths.map((p) => result({ path: p.split('/').pop() ?? p }))
		);
		const releases: Array<() => void> = [];
		mockHost.simfileDriveBackup.mockImplementation(
			() =>
				new Promise((resolve) => {
					releases.push(() => resolve(null));
				})
		);

		const restorePromise = linkingService.collectRestoreCandidates(restNodes, () => true);
		// Let the collection's fanout occupy every semaphore slot.
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6));

		let current = true;
		const discoverPromise = linkingService.discoverCandidates(discNodes, () => current);
		// Flush microtasks so both queued validations reach their
		// semaphore waits before the request goes stale.
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));

		current = false;
		releases.splice(0).forEach((release) => release());

		await expect(discoverPromise).resolves.toBe('stale');
		await restorePromise;
		// Only the six already in flight issued reads: both queued
		// validations found every waiter stale at admission and skipped
		// the IPC entirely.
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6);
	});

	it('issues exactly one shared IPC when a semaphore-queued waiter remains current', async () => {
		// Same saturation, but the queued entry has TWO waiters: a
		// discovery that goes stale and a second discovery validating the
		// SAME simfile id that stays current. Dedup puts both waiters on
		// one entry, so at admission the surviving waiter triggers
		// exactly one read — shared by both callers.
		const restNodes = Array.from({ length: 6 }, (_, i) =>
			makeNode({ name: `H${i}`, path: `/ws/H${i}` })
		);
		const staleNode = makeNode({ name: 'HD0', path: '/ws/HD0' });
		const currentNode = makeNode({ name: 'HC0', path: '/ws/HC0' });
		const idsByPath = new Map([
			...restNodes.map((n, i) => [n.path, `sim-qshr-h${i}`] as const),
			[staleNode.path, 'sim-qshr-shared'] as const,
			[currentNode.path, 'sim-qshr-shared'] as const
		]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation(
			(path: string) =>
				({
					linkedSimFileId: idsByPath.get(path),
					linkedAt: '2026-01-01T00:00:00.000Z',
					cloudSongData: { id: idsByPath.get(path) }
				}) as never
		);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockImplementation(async (paths: string[]) =>
			paths.map((p) => result({ path: p.split('/').pop() ?? p }))
		);
		const releases: Array<() => void> = [];
		mockHost.simfileDriveBackup.mockImplementation(
			() =>
				new Promise((resolve) => {
					releases.push(() => resolve(null));
				})
		);

		const restorePromise = linkingService.collectRestoreCandidates(restNodes, () => true);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6));

		let staleCurrent = true;
		// The first discovery creates the shared validation entry and
		// queues it behind the full semaphore.
		const staleDiscovery = linkingService.discoverCandidates([staleNode], () => staleCurrent);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The second discovery validates the SAME simfile id: it joins the
		// queued entry as a second waiter instead of queueing separately.
		const currentDiscovery = linkingService.discoverCandidates([currentNode], () => true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));

		staleCurrent = false;
		// Free the six saturated slots; the queued entry admits, sees one
		// live waiter, and issues its single read.
		releases.splice(0).forEach((release) => release());
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(7));
		releases.splice(0).forEach((release) => release());

		await expect(staleDiscovery).resolves.toBe('stale');
		const currentCandidates = await currentDiscovery;
		await restorePromise;
		expect(currentCandidates).toHaveLength(1);
		expect(currentCandidates?.[0]?.candidateSimfileId).toBe('sim-qshr-shared');
		// Six saturated reads plus exactly ONE shared read for the queued
		// entry — the stale waiter did not trigger a second IPC.
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(7);
		expect(
			mockHost.simfileDriveBackup.mock.calls.filter(([id]) => id === 'sim-qshr-shared')
		).toHaveLength(1);
	});
});

describe('parseDriveFolderIdOrUrl (manual entry validation)', () => {
	it('accepts bare ids and recognized Drive folder URLs', () => {
		expect(parseDriveFolderIdOrUrl('folder-1')).toBe('folder-1');
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/drive/folders/folder-1')).toBe(
			'folder-1'
		);
		expect(
			parseDriveFolderIdOrUrl('https://drive.google.com/drive/folders/folder-1?usp=sharing')
		).toBe('folder-1');
		expect(parseDriveFolderIdOrUrl('https://www.drive.google.com/file/d/folder-9/view')).toBe(
			'folder-9'
		);
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/open?id=folder-7')).toBe(
			'folder-7'
		);
	});

	it('rejects non-Google, insecure, spaced, and malformed values', () => {
		expect(parseDriveFolderIdOrUrl('https://evil.example/drive/folders/folder-1')).toBeNull();
		expect(
			parseDriveFolderIdOrUrl('http://drive.google.com/drive/folders/folder-1')
		).toBeNull();
		expect(parseDriveFolderIdOrUrl('not a folder!!')).toBeNull();
		expect(parseDriveFolderIdOrUrl('')).toBeNull();
		expect(parseDriveFolderIdOrUrl('https://drive.google.com/drive/folders/')).toBeNull();
	});
});

describe('restore step (upgrade path)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockScope.userId = 'user-1';
		mockScope.path = '/ws';
		mockScope.subWorkspace = null;
		mockHost.setWorkspaceSongLinkIfCurrent.mockResolvedValue('set');
		// Default ownership validation succeeds for restore confirms.
		mockHost.simfileDriveBackup.mockResolvedValue({
			simfileId: 'sim-a',
			folderId: 'folder-a',
			folderName: 'Folder A',
			status: 'SETUP_REQUIRED'
		});
	});

	const offer = (overrides: Partial<DriveRestoreCandidate> = {}): DriveRestoreCandidate => ({
		path: '/ws/A',
		name: 'A',
		simfileId: 'sim-a',
		folderId: null,
		folderName: null,
		ownerId: 'user-1',
		workspacePath: '/ws',
		offerGeneration: linkingService.currentRestoreOfferGeneration(),
		...overrides
	});

	it('collect offers exactly the owner-validated v2 ids (device ids skipped)', async () => {
		const v2 = new Map([
			['/ws/A', 'sim-a'],
			['/ws/B', 'sim-foreign'],
			['/ws/D', 'sim-d-v2']
		]);
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation((path: string) =>
			v2.has(path)
				? ({
						linkedSimFileId: v2.get(path),
						linkedAt: '2026-01-01T00:00:00.000Z',
						cloudSongData: { id: v2.get(path) }
					} as never)
				: null
		);
		mockHost.simfileDriveBackup.mockImplementation(async (id: string) => {
			if (id === 'sim-a') {
				return {
					simfileId: 'sim-a',
					folderId: 'folder-a',
					folderName: 'Folder A',
					status: 'SETUP_REQUIRED'
				};
			}
			throw new Error('FORBIDDEN');
		});
		const nodes = [
			makeNode({ name: 'A', path: '/ws/A' }),
			makeNode({ name: 'B', path: '/ws/B' }),
			makeNode({ name: 'C', path: '/ws/C' }),
			makeNode({ name: 'D', path: '/ws/D', linkedSimFileId: 'sim-d' })
		];

		const candidates = await linkingService.collectRestoreCandidates(nodes, () => true);

		expect(candidates).toEqual([
			{
				path: '/ws/A',
				name: 'A',
				simfileId: 'sim-a',
				folderId: 'folder-a',
				folderName: 'Folder A',
				ownerId: 'user-1',
				workspacePath: '/ws',
				offerGeneration: expect.any(Number)
			}
		]);
		// Device-linked D never reaches validation with either id.
		expect(mockHost.simfileDriveBackup).not.toHaveBeenCalledWith('sim-d');
		expect(mockHost.simfileDriveBackup).not.toHaveBeenCalledWith('sim-d-v2');
		// Collection writes nothing.
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
	});

	it('confirm writes native links under the initiating scope and applies them', async () => {
		const outcome = await linkingService.confirmRestoreCandidates([
			offer({ folderId: 'folder-a', folderName: 'A' })
		]);
		expect(outcome).toEqual({ linked: ['/ws/A'], failed: [], stopped: false });
		expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
			'/ws/A',
			'sim-a',
			'user-1',
			'/ws'
		);
		expect(workspaceStore.applySongLinkIds).toHaveBeenCalledWith(
			{ '/ws/A': 'sim-a' },
			expect.any(Map)
		);
		expect(workspaceStore.setDriveRestoreCandidates).toHaveBeenCalledWith([]);
	});

	it('confirm under another account writes nothing for its stale offers', async () => {
		// Offers collected (and owner-validated) under user-1, then a
		// logout -> login-as-user-2 sequence: confirming them under B must
		// never write A's catalog id into B's device map.
		mockScope.userId = 'user-2';
		const outcome = await linkingService.confirmRestoreCandidates([offer()]);
		expect(outcome.linked).toEqual([]);
		expect(outcome.failed).toEqual(['/ws/A']);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		// Zero writes; the stale offer set is cleared (never repopulated).
		expect(workspaceStore.setDriveRestoreCandidates).toHaveBeenCalledWith([]);
	});

	it('drops offers the current account no longer owns (batch revalidation)', async () => {
		mockHost.simfileDriveBackup.mockRejectedValue(new Error('FORBIDDEN'));
		const outcome = await linkingService.confirmRestoreCandidates([offer()]);
		expect(outcome.linked).toEqual([]);
		expect(outcome.failed).toEqual(['/ws/A']);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		// The unowned offer is dropped, not re-offered.
		expect(workspaceStore.setDriveRestoreCandidates).toHaveBeenCalledWith([]);
	});

	it('switching back re-scopes: a fresh collection confirms under its owner', async () => {
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-a',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-a' }
		} as never);
		mockHost.simfileDriveBackup.mockResolvedValue({
			simfileId: 'sim-a',
			folderId: 'folder-a',
			folderName: 'Folder A',
			status: 'SETUP_REQUIRED'
		});
		// Back as user-1: the re-collected offer is bound to user-1 again.
		mockScope.userId = 'user-1';
		const collected = await linkingService.collectRestoreCandidates(
			[makeNode({ name: 'A', path: '/ws/A' })],
			() => true
		);
		expect(collected?.[0]).toMatchObject({ ownerId: 'user-1', workspacePath: '/ws' });
		const outcome = await linkingService.confirmRestoreCandidates(collected ?? []);
		expect(outcome.linked).toEqual(['/ws/A']);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
			'/ws/A',
			'sim-a',
			'user-1',
			'/ws'
		);
	});

	it('confirm stops without applying when the scope switches during persist', async () => {
		mockHost.setWorkspaceSongLinkIfCurrent.mockImplementation(async () => {
			mockScope.userId = 'user-2';
		});
		const outcome = await linkingService.confirmRestoreCandidates(
			[offer(), offer({ path: '/ws/B', name: 'B', simfileId: 'sim-b' })],
			() => mockScope.userId === 'user-1'
		);
		expect(outcome.stopped).toBe(true);
		expect(outcome.linked).toEqual([]);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		// Conditional final update: nothing is repopulated after the switch.
		expect(workspaceStore.setDriveRestoreCandidates).not.toHaveBeenCalled();
	});

	it('an older offer set cannot confirm after a newer collection', async () => {
		const oldOffer = offer();
		// A newer collection bumps the offer-set generation (empty batch is
		// still a collection initiation).
		await linkingService.collectRestoreCandidates([], () => true);

		const outcome = await linkingService.confirmRestoreCandidates([oldOffer]);

		expect(outcome.stopped).toBe(true);
		expect(outcome.linked).toEqual([]);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.setDriveRestoreCandidates).not.toHaveBeenCalled();
	});

	it('replaying a pre-confirmation offer is stale after confirmation changes the set', async () => {
		const capturedA = offer();
		const capturedB = offer({ path: '/ws/B', name: 'B', simfileId: 'sim-b' });
		const oldGeneration = capturedA.offerGeneration;
		const failB = async (path: string) => {
			if (path === '/ws/B') throw new Error('disk full');
			return 'set';
		};
		mockHost.setWorkspaceSongLinkIfCurrent.mockImplementation(failB);
		const outcome = await linkingService.confirmRestoreCandidates([capturedA, capturedB]);
		expect(outcome).toEqual({ linked: ['/ws/A'], failed: ['/ws/B'], stopped: false });
		// Remaining offers are re-keyed to the new offer-set identity.
		const remaining =
			vi.mocked(workspaceStore.setDriveRestoreCandidates).mock.calls.at(-1)?.[0] ?? [];
		expect(remaining.map((c) => c.path)).toEqual(['/ws/B']);
		expect(remaining[0].offerGeneration).not.toBe(oldGeneration);
		expect(remaining[0].offerGeneration).toBe(linkingService.currentRestoreOfferGeneration());

		vi.clearAllMocks();
		mockHost.setWorkspaceSongLinkIfCurrent.mockImplementation(failB);
		// Replaying the OLD captured offers is rejected as stale: no writes.
		const replay = await linkingService.confirmRestoreCandidates([capturedA, capturedB]);
		expect(replay.stopped).toBe(true);
		expect(replay.linked).toEqual([]);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();

		// The re-keyed remaining offer is still confirmable (write attempted).
		const retry = await linkingService.confirmRestoreCandidates(remaining);
		expect(retry.stopped).toBe(false);
		expect(retry.failed).toEqual(['/ws/B']);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
			'/ws/B',
			'sim-b',
			'user-1',
			'/ws'
		);
	});

	it('preserves a newer manual link landing during validation (conditional write changed)', async () => {
		let resolveValidation!: (value: unknown) => void;
		mockHost.simfileDriveBackup.mockReturnValueOnce(
			new Promise<unknown>((resolve) => {
				resolveValidation = resolve;
			}) as never
		);
		// Native conditional write: a different existing association (the
		// manual link) is preserved and reported 'changed'.
		mockHost.setWorkspaceSongLinkIfCurrent.mockResolvedValue('changed');

		const pending = linkingService.confirmRestoreCandidates([offer()]);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalled());
		resolveValidation({
			simfileId: 'sim-a',
			folderId: 'folder-a',
			folderName: 'Folder A',
			status: 'SETUP_REQUIRED'
		});
		const outcome = await pending;

		expect(outcome.linked).toEqual([]);
		expect(outcome.failed).toEqual([]);
		expect(outcome.stopped).toBe(false);
		expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledWith(
			'/ws/A',
			'sim-a',
			'user-1',
			'/ws'
		);
		expect(mockHost.setWorkspaceSongLink).not.toHaveBeenCalled();
		// The newer manual association is kept: no store apply for the
		// stale offer, and it is dropped from the remaining offer set.
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.setDriveRestoreCandidates).toHaveBeenCalledWith([]);
	});

	it('a newer collection starting mid-confirm prevents the stale store update', async () => {
		let resolvePersist!: () => void;
		mockHost.setWorkspaceSongLinkIfCurrent.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				resolvePersist = resolve;
			})
		);
		const pending = linkingService.confirmRestoreCandidates([offer()]);
		await vi.waitFor(() =>
			expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledTimes(1)
		);
		// Newer same-scope collection while the persist is in flight.
		await linkingService.collectRestoreCandidates([], () => true);
		resolvePersist();
		const outcome = await pending;

		expect(outcome.stopped).toBe(true);
		expect(outcome.linked).toEqual([]);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.setDriveRestoreCandidates).not.toHaveBeenCalled();
	});

	it('a collection still running does not stop an in-flight confirmation', async () => {
		vi.spyOn(linkageCacheService, 'getLinkage').mockReturnValue({
			linkedSimFileId: 'sim-collect-pending',
			linkedAt: '2026-01-01T00:00:00.000Z',
			cloudSongData: { id: 'sim-collect-pending' }
		} as never);
		let resolveConfirmValidation!: (value: unknown) => void;
		let resolveCollectValidation!: (value: unknown) => void;
		mockHost.simfileDriveBackup
			.mockReturnValueOnce(
				new Promise<unknown>((resolve) => {
					resolveConfirmValidation = resolve;
				}) as never
			)
			.mockReturnValueOnce(
				new Promise<unknown>((resolve) => {
					resolveCollectValidation = resolve;
				}) as never
			);

		const pendingConfirm = linkingService.confirmRestoreCandidates([offer()]);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(1));

		// A background collection starts (e.g. a folder expansion) but is
		// still validating when the confirmation finishes. Initiation
		// alone must not supersede the confirmation: only a COMMITTED
		// new offer set may stop it.
		const pendingCollect = linkingService.collectRestoreCandidates(
			[makeNode({ name: 'C', path: '/ws/C' })],
			() => true
		);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(2));

		resolveConfirmValidation({
			simfileId: 'sim-a',
			folderId: 'folder-a',
			folderName: 'Folder A',
			status: 'SETUP_REQUIRED'
		});
		const outcome = await pendingConfirm;
		expect(outcome).toEqual({ linked: ['/ws/A'], failed: [], stopped: false });

		// The collection then observes the confirmation's committed offer
		// generation and discards itself without committing.
		resolveCollectValidation({
			simfileId: 'sim-collect-pending',
			folderId: 'folder-c',
			folderName: 'Folder C',
			status: 'SETUP_REQUIRED'
		});
		await expect(pendingCollect).resolves.toBeNull();
	});

	it('invalidating the offer set during an in-flight native write blocks its state update', async () => {
		let resolvePersist!: () => void;
		mockHost.setWorkspaceSongLinkIfCurrent.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				resolvePersist = resolve;
			})
		);
		const pending = linkingService.confirmRestoreCandidates([offer()]);
		await vi.waitFor(() =>
			expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledTimes(1)
		);
		// A successful discovery (or logout/view change) supersedes the set
		// while the native write is already in flight.
		linkingService.invalidateRestoreOfferSet();
		resolvePersist();
		const outcome = await pending;

		expect(outcome.stopped).toBe(true);
		// The write itself cannot be recalled natively; its state update and
		// the final offer repopulation must not happen.
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.setDriveRestoreCandidates).not.toHaveBeenCalled();
	});

	it('an A→B→A subworkspace switch during confirm invalidates the batch', async () => {
		let resolvePersist!: () => void;
		mockHost.setWorkspaceSongLinkIfCurrent.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				resolvePersist = resolve;
			})
		);
		const pending = linkingService.confirmRestoreCandidates([offer()]);
		await vi.waitFor(() =>
			expect(mockHost.setWorkspaceSongLinkIfCurrent).toHaveBeenCalledTimes(1)
		);
		// Leave and return to the same subworkspace: every value comparison
		// passes again, the scope generation must not.
		mockScope.subWorkspace = 'sub-1';
		mockScope.emit();
		mockScope.subWorkspace = 'sub-2';
		mockScope.emit();
		mockScope.subWorkspace = null;
		mockScope.emit();
		resolvePersist();
		const outcome = await pending;

		expect(outcome.stopped).toBe(true);
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		expect(workspaceStore.setDriveRestoreCandidates).not.toHaveBeenCalled();
	});

	it('restore confirmation queues its fresh validation behind a saturated fanout', async () => {
		// Six discovery validations saturate every global semaphore slot;
		// the confirmation's uncached ownership recheck must queue behind
		// them — total in-flight simfileDriveBackup reads never exceed
		// the shared cap of six, and the offer still confirms once a
		// slot frees.
		const discNodes = Array.from({ length: 6 }, (_, i) =>
			makeNode({ name: `D${i}`, path: `/ws/D${i}` })
		);
		const idsByPath = new Map(discNodes.map((n, i) => [n.path, `sim-cap-d${i}`] as const));
		vi.spyOn(linkageCacheService, 'getLinkage').mockImplementation((path: string) =>
			idsByPath.has(path)
				? ({
						linkedSimFileId: idsByPath.get(path),
						linkedAt: '2026-01-01T00:00:00.000Z',
						cloudSongData: { id: idsByPath.get(path) }
					} as never)
				: null
		);
		mockHost.readWorkspaceSongLinks.mockResolvedValue({});
		mockHost.discoverBackupFolders.mockResolvedValue(
			discNodes.map((n) => result({ path: n.name }))
		);
		let inFlight = 0;
		let maxInFlight = 0;
		const releases: Array<() => void> = [];
		mockHost.simfileDriveBackup.mockImplementation(
			() =>
				new Promise((resolve) => {
					inFlight += 1;
					maxInFlight = Math.max(maxInFlight, inFlight);
					releases.push(() => {
						inFlight -= 1;
						resolve(null);
					});
				})
		);

		const discovery = linkingService.discoverCandidates(discNodes, () => true);
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6));

		// The confirmation's fresh (uncached) validation queues behind the
		// saturated fanout: no seventh read may start while all six run.
		const confirm = linkingService.confirmRestoreCandidates([offer()]);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(6);

		releases.splice(0).forEach((release) => release());
		await discovery;
		// The queued fresh validation acquires a freed slot and issues its
		// read — still capped — then the offer writes and confirms.
		await vi.waitFor(() => expect(mockHost.simfileDriveBackup).toHaveBeenCalledTimes(7));
		releases.splice(0).forEach((release) => release());

		const outcome = await confirm;
		expect(maxInFlight).toBeLessThanOrEqual(6);
		expect(outcome).toEqual({ linked: ['/ws/A'], failed: [], stopped: false });
	});

	it('keeps an offer for retry when the native write does not confirm with set', async () => {
		// Only an explicit 'set' confirms the conditional write: any other
		// status is an unconfirmed persist, so the candidate must fail,
		// stay in the remaining offer set, and never touch the store.
		mockHost.setWorkspaceSongLinkIfCurrent.mockResolvedValue('busy');
		const outcome = await linkingService.confirmRestoreCandidates([offer()]);
		expect(outcome).toEqual({ linked: [], failed: ['/ws/A'], stopped: false });
		expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
		const remaining =
			vi.mocked(workspaceStore.setDriveRestoreCandidates).mock.calls.at(-1)?.[0] ?? [];
		expect(remaining.map((c) => c.path)).toEqual(['/ws/A']);
	});

	it('reports a candidate failed when a competing same-path operation holds the link guard', async () => {
		// tryBeginLinkOperation inside the write loop must refuse while
		// another operation owns the path: the candidate fails honestly
		// and its offer survives for retry — the competing write is never
		// overwritten.
		const release = tryBeginLinkOperation('/ws/A');
		expect(release).not.toBeNull();
		try {
			const outcome = await linkingService.confirmRestoreCandidates([offer()]);
			expect(outcome).toEqual({ linked: [], failed: ['/ws/A'], stopped: false });
			expect(mockHost.setWorkspaceSongLinkIfCurrent).not.toHaveBeenCalled();
			expect(workspaceStore.applySongLinkIds).not.toHaveBeenCalled();
			const remaining =
				vi.mocked(workspaceStore.setDriveRestoreCandidates).mock.calls.at(-1)?.[0] ?? [];
			expect(remaining.map((c) => c.path)).toEqual(['/ws/A']);
		} finally {
			release?.();
		}
	});
});

describe('no title/fuzzy auto-link surface remains', () => {
	it('linkingService exposes no fuzzy/title matching helpers', () => {
		expect(linkingService).not.toHaveProperty('autoLinkSimFilesToFolders');
		expect(linkingService).not.toHaveProperty('findMatchingSimFile');
		expect(linkingService).not.toHaveProperty('isFuzzyMatch');
		expect(linkingService).not.toHaveProperty('normalizeTitle');
	});
});
