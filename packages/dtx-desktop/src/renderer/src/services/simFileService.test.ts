import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { simFileService } from './simFileService';
import { desktopHost } from './desktopHost';
import { authStore } from '../stores/authStore';

vi.mock('./desktopHost', () => ({
	desktopHost: {
		fetchUserSimfiles: vi.fn(),
		getPreviewUrl: vi.fn(),
		getSoundPreviewUrl: vi.fn(),
		getNextDisplayId: vi.fn()
	}
}));

// simFileService imports linkingService for its owner-validation cache
// invalidation; stub it so this suite stays focused on catalog caching.
vi.mock('./linkingService', () => ({
	linkingService: {
		invalidateOwnerValidationCache: vi.fn()
	}
}));

const host = vi.mocked(desktopHost);

// Shared behavioral seam: the exact camelCase full-simfile JSON emitted by
// the native boundary (src-tauri/tests/fixtures/simfile_model.json). Read at
// runtime with Node so tests stay excluded from the production typecheck
// (tsconfig.web.json). This test asserts the renderer reads the current
// model's field names off real native-shaped traffic.
const sharedSimfileFixture = JSON.parse(
	readFileSync(resolve(process.cwd(), 'src-tauri/tests/fixtures/simfile_model.json'), 'utf8')
);

// Mock localStorage
const localStorageMock = {
	getItem: vi.fn(),
	setItem: vi.fn(),
	removeItem: vi.fn(),
	clear: vi.fn()
};

Object.defineProperty(global, 'localStorage', {
	value: localStorageMock,
	writable: true
});

describe('SimFileService', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		authStore.reset();
		authStore.setUser({ id: 'user-1', email: 'user-1@example.com' });
		localStorageMock.getItem.mockReturnValue(null);
	});

	describe('fetchUserSimFiles', () => {
		it('should fetch user simFiles from the Rust backend', async () => {
			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [sharedSimfileFixture],
				fromCache: false
			});

			const result = await simFileService.fetchUserSimFiles();

			expect(host.fetchUserSimfiles).toHaveBeenCalledWith();
			expect(result.data).toEqual([sharedSimfileFixture]);
			// Renderer code reads the current-model field names of the native payload
			expect(result.data[0].title).toBe('Fixture Song');
			expect(result.data[0].artist).toBe('Fixture Artist');
			expect(result.data[0].bpm).toBe(123.5);
			expect(result.data[0].isPublished).toBe(true);
			expect(result.data[0].publishDate).toBe('2026-08-15');
			expect(result.data[0].dtxFiles).toEqual([{ id: 99, label: 'EXT', level: 85 }]);
			expect(result.fromCache).toBe(false);
			expect(result.error).toBeUndefined();
		});

		it('should return cached data when available', async () => {
			const cachedData = [sharedSimfileFixture];
			const cacheTimestamp = Date.now().toString();

			localStorageMock.getItem
				.mockReturnValueOnce(JSON.stringify({ ownerId: 'user-1', data: cachedData }))
				.mockReturnValueOnce(cacheTimestamp);

			const result = await simFileService.fetchUserSimFiles();

			expect(host.fetchUserSimfiles).not.toHaveBeenCalled();
			expect(result.data).toEqual(cachedData);
			expect(result.data[0].title).toBe('Fixture Song');
			expect(result.fromCache).toBe(true);
		});

		it('drops a cache entry written by a different owner and refetches', async () => {
			const foreignData = [{ ...sharedSimfileFixture, title: 'Other Account Song' }];
			localStorageMock.getItem
				.mockReturnValueOnce(JSON.stringify({ ownerId: 'user-2', data: foreignData }))
				.mockReturnValueOnce(Date.now().toString());

			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [sharedSimfileFixture],
				fromCache: false
			});

			const result = await simFileService.fetchUserSimFiles();

			// The foreign entry is never served: IPC runs and the stale keys
			// are removed so the other owner's data cannot linger.
			expect(host.fetchUserSimfiles).toHaveBeenCalledWith();
			expect(result.data).toEqual([sharedSimfileFixture]);
			expect(result.fromCache).toBe(false);
			expect(localStorageMock.removeItem).toHaveBeenCalledWith('simfiles_cache_v2');
			expect(localStorageMock.removeItem).toHaveBeenCalledWith('simfiles_cache_timestamp_v2');
		});

		it('bypasses the cache entirely when no owner is authenticated', async () => {
			authStore.logout();
			localStorageMock.getItem.mockReturnValue(
				JSON.stringify({ ownerId: 'user-1', data: [sharedSimfileFixture] })
			);
			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [sharedSimfileFixture],
				fromCache: false
			});

			const result = await simFileService.fetchUserSimFiles();

			expect(host.fetchUserSimfiles).toHaveBeenCalledWith();
			expect(result.fromCache).toBe(false);
			// No unscoped write: the cache keys are never populated.
			expect(localStorageMock.setItem).not.toHaveBeenCalledWith(
				'simfiles_cache_v2',
				expect.anything()
			);
		});

		it('should handle errors from the Rust backend', async () => {
			host.fetchUserSimfiles.mockResolvedValue({
				success: false,
				data: [],
				fromCache: false,
				error: 'Authentication failed'
			});

			const result = await simFileService.fetchUserSimFiles();

			expect(result.error).toBe('Authentication failed');
			expect(result.data).toEqual([]);
		});

		it('clears corrupt cache entry and falls through to IPC on JSON parse failure', async () => {
			localStorageMock.getItem
				.mockReturnValueOnce('NOT_VALID_JSON')
				.mockReturnValueOnce(Date.now().toString());

			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [],
				fromCache: false
			});

			await simFileService.fetchUserSimFiles();

			expect(localStorageMock.removeItem).toHaveBeenCalledWith('simfiles_cache_v2');
			expect(localStorageMock.removeItem).toHaveBeenCalledWith('simfiles_cache_timestamp_v2');
		});

		it('ignores a valid-looking legacy cache under the v1 key and still calls IPC', async () => {
			// A previous app version cached the old snake_case shape under
			// 'simfiles_cache'. The v2 service must not read, migrate, or
			// delete it — it simply misses and falls through to IPC.
			localStorageMock.getItem.mockImplementation((key: string) => {
				if (key === 'simfiles_cache') {
					return JSON.stringify([{ id: 1, title: 'Old Shape', is_published: false }]);
				}
				if (key === 'simfiles_cache_timestamp') return Date.now().toString();
				return null;
			});

			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [sharedSimfileFixture],
				fromCache: false
			});

			const result = await simFileService.fetchUserSimFiles();

			expect(host.fetchUserSimfiles).toHaveBeenCalledWith();
			expect(result.data).toEqual([sharedSimfileFixture]);
			expect(localStorageMock.removeItem).not.toHaveBeenCalledWith('simfiles_cache');
			expect(localStorageMock.removeItem).not.toHaveBeenCalledWith(
				'simfiles_cache_timestamp'
			);
		});
	});

	describe('cache management', () => {
		it('should clear cache', () => {
			simFileService.clearCache();

			expect(localStorageMock.removeItem).toHaveBeenCalledWith('simfiles_cache_v2');
			expect(localStorageMock.removeItem).toHaveBeenCalledWith('simfiles_cache_timestamp_v2');
		});

		it('real clearCache removes simfiles entries but preserves dtx_linkage_cache_v2 byte-for-byte', () => {
			// Real-path evidence (HPA-1191 Task 4 fix round 1): run the REAL
			// simFileService.clearCache() against functional (Map-backed)
			// storage seeded with both the disposable simfiles cache and the
			// durable v2 linkage candidates. Only the simfiles keys may be
			// removed; the linkage entry must survive byte-for-byte. (The
			// TopToolbar test mocks this service, so it cannot prove this.)
			const linkageEntry = JSON.stringify({
				'/ws/SongA': { linkedSimFileId: 'sim-a', linkedAt: '', cloudSongData: null }
			});
			const store = new Map<string, string>([
				['simfiles_cache_v2', JSON.stringify([{ id: 1, title: 'Cached Song' }])],
				['simfiles_cache_timestamp_v2', Date.now().toString()],
				['dtx_linkage_cache_v2', linkageEntry]
			]);
			localStorageMock.getItem.mockImplementation((key: string) => store.get(key) ?? null);
			localStorageMock.setItem.mockImplementation((key: string, value: string) => {
				store.set(key, value);
			});
			localStorageMock.removeItem.mockImplementation((key: string) => {
				store.delete(key);
			});
			// Faithful localStorage semantics: clear() removes ALL keys. Without
			// this, a regression calling localStorage.clear() in clearCache()
			// would pass while wiping the linkage entry in the real app.
			localStorageMock.clear.mockImplementation(() => {
				store.clear();
			});

			simFileService.clearCache();

			expect(store.has('simfiles_cache_v2')).toBe(false);
			expect(store.has('simfiles_cache_timestamp_v2')).toBe(false);
			expect(store.get('dtx_linkage_cache_v2')).toBe(linkageEntry);
			expect(localStorageMock.removeItem).not.toHaveBeenCalledWith('dtx_linkage_cache_v2');
			expect(localStorageMock.clear).not.toHaveBeenCalled();

			// Restore default mock behavior for subsequent tests.
			localStorageMock.getItem.mockReset();
			localStorageMock.setItem.mockReset();
			localStorageMock.removeItem.mockReset();
			localStorageMock.clear.mockReset();
			localStorageMock.getItem.mockReturnValue(null);
		});

		it('should refresh user simFiles by clearing cache and fetching new data', async () => {
			const mockData = [{ id: 1, title: 'Refreshed Song' }];
			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: mockData,
				fromCache: false
			});

			const result = await simFileService.refreshUserSimFiles();

			expect(localStorageMock.removeItem).toHaveBeenCalled();
			expect(result.data).toEqual(mockData);
		});

		it('should fall through to IPC when cache timestamp is expired', async () => {
			const expiredTimestamp = (Date.now() - 10 * 60 * 1000).toString();
			localStorageMock.getItem
				.mockReturnValueOnce(JSON.stringify({ ownerId: 'user-1', data: [{ id: 1 }] }))
				.mockReturnValueOnce(expiredTimestamp);

			host.fetchUserSimfiles.mockResolvedValue({ success: true, data: [], fromCache: false });

			await simFileService.fetchUserSimFiles();

			expect(host.fetchUserSimfiles).toHaveBeenCalledWith();
		});

		it('should handle setCachedData localStorage errors gracefully', async () => {
			localStorageMock.getItem.mockReturnValue(null);
			localStorageMock.setItem.mockImplementation(() => {
				throw new Error('Storage full');
			});
			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [{ id: 1, title: 'Test' }],
				fromCache: false
			});

			await expect(simFileService.fetchUserSimFiles()).resolves.toBeDefined();
		});

		it('should return error result when IPC throws', async () => {
			localStorageMock.getItem.mockReturnValue(null);
			host.fetchUserSimfiles.mockRejectedValue(new Error('IPC failure'));

			const result = await simFileService.fetchUserSimFiles();

			expect(result.data).toEqual([]);
			expect(result.fromCache).toBe(false);
			expect(result.error).toBe('IPC failure');
		});

		it('keeps an in-flight fetch current across a cache-only clear so fresh data still lands', async () => {
			let resolveFetch!: (value: {
				success: boolean;
				data: unknown[];
				fromCache: boolean;
			}) => void;
			host.fetchUserSimfiles.mockReturnValue(
				new Promise((resolve) => {
					resolveFetch = resolve;
				})
			);

			const pending = simFileService.fetchUserSimFiles();
			expect(simFileService.hasPendingFetch()).toBe(true);

			// Toolbar/command-palette Clear Cache removes the cached copy but
			// must not orphan the server response already on its way.
			simFileService.clearCache();
			resolveFetch({ success: true, data: [sharedSimfileFixture], fromCache: false });

			const result = await pending;

			expect(result.stale).toBeUndefined();
			expect(result.data).toEqual([sharedSimfileFixture]);
			expect(simFileService.hasPendingFetch()).toBe(false);
			expect(localStorageMock.setItem).toHaveBeenCalledWith(
				'simfiles_cache_v2',
				expect.stringContaining('user-1')
			);
		});

		it('marks a deferred response stale after invalidateInFlightFetches: no cache write, stale flag set', async () => {
			let resolveFetch!: (value: {
				success: boolean;
				data: unknown[];
				fromCache: boolean;
			}) => void;
			host.fetchUserSimfiles.mockReturnValue(
				new Promise((resolve) => {
					resolveFetch = resolve;
				})
			);

			const pending = simFileService.fetchUserSimFiles();
			expect(simFileService.hasPendingFetch()).toBe(true);

			// Logout/refresh while the fetch is in flight.
			simFileService.invalidateInFlightFetches();
			resolveFetch({ success: true, data: [sharedSimfileFixture], fromCache: false });

			const result = await pending;

			expect(result.stale).toBe(true);
			expect(result.error).toBeUndefined();
			expect(simFileService.hasPendingFetch()).toBe(false);
			// The superseded response never reached localStorage.
			expect(localStorageMock.setItem).not.toHaveBeenCalledWith(
				'simfiles_cache_v2',
				expect.anything()
			);
		});

		it('refreshUserSimFiles supersedes an older in-flight fetch', async () => {
			let resolveFirst!: (value: {
				success: boolean;
				data: unknown[];
				fromCache: boolean;
			}) => void;
			host.fetchUserSimfiles
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveFirst = resolve;
					})
				)
				.mockResolvedValueOnce({
					success: true,
					data: [sharedSimfileFixture],
					fromCache: false
				});

			const pending = simFileService.fetchUserSimFiles();
			const refreshed = await simFileService.refreshUserSimFiles();
			resolveFirst({ success: true, data: [], fromCache: false });

			expect(refreshed.stale).toBeUndefined();
			expect(refreshed.data).toEqual([sharedSimfileFixture]);
			expect((await pending).stale).toBe(true);
		});

		it('marks a deferred error stale after invalidateInFlightFetches instead of surfacing it', async () => {
			let rejectFetch!: (error: Error) => void;
			host.fetchUserSimfiles.mockReturnValue(
				new Promise((_resolve, reject) => {
					rejectFetch = reject;
				})
			);

			const pending = simFileService.fetchUserSimFiles();
			simFileService.invalidateInFlightFetches();
			rejectFetch(new Error('IPC failure'));

			const result = await pending;

			expect(result.stale).toBe(true);
			expect(result.error).toBeUndefined();
		});

		it('marks a deferred response stale when the owner switches mid-flight', async () => {
			let resolveFetch!: (value: {
				success: boolean;
				data: unknown[];
				fromCache: boolean;
			}) => void;
			host.fetchUserSimfiles.mockReturnValue(
				new Promise((resolve) => {
					resolveFetch = resolve;
				})
			);

			const pending = simFileService.fetchUserSimFiles();
			// Account A → B while A's catalog request is still open. The
			// response must not be cached or committed under B.
			authStore.setUser({ id: 'user-2', email: 'user-2@example.com' });
			resolveFetch({ success: true, data: [sharedSimfileFixture], fromCache: false });

			const result = await pending;

			expect(result.stale).toBe(true);
			expect(localStorageMock.setItem).not.toHaveBeenCalledWith(
				'simfiles_cache_v2',
				expect.anything()
			);
		});

		it('a same-owner deferred response still commits and caches normally', async () => {
			let resolveFetch!: (value: {
				success: boolean;
				data: unknown[];
				fromCache: boolean;
			}) => void;
			host.fetchUserSimfiles.mockReturnValue(
				new Promise((resolve) => {
					resolveFetch = resolve;
				})
			);

			const pending = simFileService.fetchUserSimFiles();
			resolveFetch({ success: true, data: [sharedSimfileFixture], fromCache: false });

			const result = await pending;

			expect(result.stale).toBeUndefined();
			expect(result.data).toEqual([sharedSimfileFixture]);
			expect(localStorageMock.setItem).toHaveBeenCalledWith(
				'simfiles_cache_v2',
				expect.stringContaining('user-1')
			);
		});

		it('isCurrent() flips false when a scope invalidation lands after resolution', async () => {
			// The service's stale check runs before the result resolves; a
			// caller commits after an await boundary. The predicate must
			// still report the result superseded when invalidation lands in
			// that microtask gap.
			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [sharedSimfileFixture],
				fromCache: false
			});

			const result = await simFileService.fetchUserSimFiles();

			expect(result.stale).toBeUndefined();
			expect(result.isCurrent?.()).toBe(true);

			simFileService.invalidateInFlightFetches();

			expect(result.isCurrent?.()).toBe(false);
		});

		it('isCurrent() flips false when the owner switches after resolution', async () => {
			host.fetchUserSimfiles.mockResolvedValue({
				success: true,
				data: [sharedSimfileFixture],
				fromCache: false
			});

			const result = await simFileService.fetchUserSimFiles();
			expect(result.isCurrent?.()).toBe(true);

			authStore.setUser({ id: 'user-2', email: 'user-2@example.com' });

			expect(result.isCurrent?.()).toBe(false);
		});
	});

	describe('getPreviewUrl', () => {
		it('should return preview URL from IPC', async () => {
			host.getPreviewUrl.mockResolvedValue('https://cdn.example.com/1/preview.jpg');

			const url = await simFileService.getPreviewUrl(1);

			expect(host.getPreviewUrl).toHaveBeenCalledWith(1);
			expect(url).toBe('https://cdn.example.com/1/preview.jpg');
		});

		it('should return empty string on IPC error', async () => {
			host.getPreviewUrl.mockRejectedValue(new Error('network error'));

			const url = await simFileService.getPreviewUrl(42);

			expect(url).toBe('');
		});
	});

	describe('getSoundPreviewUrl', () => {
		it('should return sound preview URL from IPC', async () => {
			host.getSoundPreviewUrl.mockResolvedValue('https://cdn.example.com/1/preview.mp3');

			const url = await simFileService.getSoundPreviewUrl(1);

			expect(host.getSoundPreviewUrl).toHaveBeenCalledWith(1);
			expect(url).toBe('https://cdn.example.com/1/preview.mp3');
		});

		it('should return empty string on IPC error', async () => {
			host.getSoundPreviewUrl.mockRejectedValue(new Error('network error'));

			const url = await simFileService.getSoundPreviewUrl(99);

			expect(url).toBe('');
		});
	});

	describe('getNextDisplayId', () => {
		it('returns the next displayId from IPC', async () => {
			host.getNextDisplayId.mockResolvedValue(7);

			const result = await simFileService.getNextDisplayId();

			expect(host.getNextDisplayId).toHaveBeenCalledWith();
			expect(result).toBe(7);
		});

		it('propagates IPC errors', async () => {
			host.getNextDisplayId.mockRejectedValue(new Error('IPC failure'));
			await expect(simFileService.getNextDisplayId()).rejects.toThrow('IPC failure');
		});

		it('rejects invalid IPC response shapes', async () => {
			host.getNextDisplayId.mockResolvedValue(undefined);
			await expect(simFileService.getNextDisplayId()).rejects.toThrow(
				'Invalid next displayId response'
			);
		});
	});
});
