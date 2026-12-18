import type { SimfileModel } from '@dtx/common';
import { get } from 'svelte/store';
import { desktopHost } from './desktopHost';
import { linkingService } from './linkingService';
import { authStore } from '../stores/authStore';

// v2: current SimfileModel-shaped cache. The v1 keys ('simfiles_cache' /
// 'simfiles_cache_timestamp') held the legacy snake_case shape and are
// deliberately left untouched — no read, migration, or deletion.
// The v2 payload binds entries to the authenticated owner
// ({ ownerId, data }): a cache written by another account is dropped on
// read rather than served.
const CACHE_KEY = 'simfiles_cache_v2';
const CACHE_TIMESTAMP_KEY = 'simfiles_cache_timestamp_v2';
const CACHE_DURATION = 5 * 60 * 1000; // 5 minutes in milliseconds

// Bumped by invalidateInFlightFetches() (logout, manual refresh) so an
// in-flight fetch started before the invalidation is superseded: its
// response must never reach localStorage or a caller's commit. A cache-only
// clear leaves an in-flight fetch current so fresh server data still lands.
let fetchGeneration = 0;
let inFlightFetches = 0;

export interface SimFileServiceResult {
	data: SimfileModel[];
	fromCache: boolean;
	error?: string;
	/**
	 * True when the fetch was superseded (logout, refresh, or owner switch)
	 * before its response landed. Callers must not commit the data, surface
	 * the error, or trigger Drive-link refresh for a stale result.
	 */
	stale?: boolean;
	/**
	 * Caller-usable currency predicate captured at fetch start. The stale
	 * check inside the service runs before the result resolves, but a
	 * caller commits after an await boundary — a scope invalidation can
	 * land in that microtask gap. Invoke this immediately before
	 * committing data/errors or triggering Drive-link refresh; false
	 * means the result belongs to a superseded scope.
	 */
	isCurrent?: () => boolean;
}

class SimFileService {
	/**
	 * Fetches all simFiles for the authenticated user via the Rust backend
	 * Includes caching logic similar to CharList.svelte
	 */
	async fetchUserSimFiles(): Promise<SimFileServiceResult> {
		const ownerId = this.currentOwnerId();
		const generation = fetchGeneration;
		const isStale = (): boolean =>
			generation !== fetchGeneration || this.currentOwnerId() !== ownerId;
		const isCurrent = (): boolean => !isStale();
		try {
			// Check cache first. Entries are bound to the owner that wrote
			// them; without an authenticated owner there is no safe scope to
			// serve from or write to, so the cache is bypassed entirely.
			const cachedResult = ownerId === null ? null : this.getCachedData(ownerId);
			if (cachedResult) {
				return {
					data: cachedResult,
					fromCache: true,
					isCurrent
				};
			}

			// Call host process to fetch simFiles
			inFlightFetches += 1;
			let result: Awaited<ReturnType<typeof desktopHost.fetchUserSimfiles>>;
			try {
				result = await desktopHost.fetchUserSimfiles();
			} finally {
				inFlightFetches -= 1;
			}

			// A response landing after logout/refresh/owner switch belongs to
			// the previous scope: never cache it and never let callers commit
			// it (or treat its failure as the new owner's error).
			if (isStale()) {
				return { data: [], fromCache: false, stale: true, isCurrent };
			}

			if (result.success === false) {
				return {
					data: result.data,
					fromCache: result.fromCache,
					error: result.error,
					isCurrent
				};
			}

			// Cache the result under the authenticated owner
			if (ownerId !== null) {
				this.setCachedData(result.data, ownerId);
			}

			return {
				data: result.data,
				fromCache: result.fromCache,
				isCurrent
			};
		} catch (error) {
			if (isStale()) {
				return { data: [], fromCache: false, stale: true, isCurrent };
			}
			console.error('Error fetching simFiles:', error);
			return {
				data: [],
				fromCache: false,
				error: error instanceof Error ? error.message : 'Unknown error occurred',
				isCurrent
			};
		}
	}

	/**
	 * Whether a catalog fetch is still in flight. Callers that receive a
	 * stale result use this to decide if they still own the loading state:
	 * a superseding fetch keeps it, an orphaned clear releases it.
	 */
	hasPendingFetch(): boolean {
		return inFlightFetches > 0;
	}

	private currentOwnerId(): string | null {
		return get(authStore).user?.id?.trim() || null;
	}

	/**
	 * Gets cached simFiles data if it exists, is still valid, and was
	 * written by the given owner. Foreign-owner or malformed entries are
	 * removed rather than served.
	 */
	private getCachedData(ownerId: string): SimfileModel[] | null {
		try {
			const cachedData = localStorage.getItem(CACHE_KEY);
			const cacheTimestamp = localStorage.getItem(CACHE_TIMESTAMP_KEY);

			if (!cachedData || !cacheTimestamp) {
				return null;
			}

			const timestamp = parseInt(cacheTimestamp, 10);
			const now = Date.now();

			// Check if cache is still valid
			if (now - timestamp > CACHE_DURATION) {
				// Cache expired, remove it
				localStorage.removeItem(CACHE_KEY);
				localStorage.removeItem(CACHE_TIMESTAMP_KEY);
				return null;
			}

			const payload: unknown = JSON.parse(cachedData);
			if (
				typeof payload !== 'object' ||
				payload === null ||
				Array.isArray(payload) ||
				(payload as { ownerId?: unknown }).ownerId !== ownerId ||
				!Array.isArray((payload as { data?: unknown }).data)
			) {
				localStorage.removeItem(CACHE_KEY);
				localStorage.removeItem(CACHE_TIMESTAMP_KEY);
				return null;
			}

			return (payload as { data: SimfileModel[] }).data;
		} catch (error) {
			console.error('Error reading cache:', error);
			// Clear the corrupt entry so it self-heals on next call
			localStorage.removeItem(CACHE_KEY);
			localStorage.removeItem(CACHE_TIMESTAMP_KEY);
			return null;
		}
	}

	/**
	 * Caches simFiles data in localStorage, bound to the authenticated owner
	 */
	private setCachedData(data: SimfileModel[], ownerId: string): void {
		try {
			localStorage.setItem(CACHE_KEY, JSON.stringify({ ownerId, data }));
			localStorage.setItem(CACHE_TIMESTAMP_KEY, Date.now().toString());
		} catch (error) {
			console.error('Error caching data:', error);
		}
	}

	/**
	 * Clears cached simFiles data without superseding an in-flight fetch:
	 * fresh server data already on its way still commits and repopulates.
	 */
	clearCache(): void {
		localStorage.removeItem(CACHE_KEY);
		localStorage.removeItem(CACHE_TIMESTAMP_KEY);
		// Cached Drive owner validations are display data from before the
		// clear; force revalidation on the next discovery.
		linkingService.invalidateOwnerValidationCache();
	}

	/**
	 * Supersedes any in-flight catalog fetch (logout, manual refresh).
	 */
	invalidateInFlightFetches(): void {
		fetchGeneration += 1;
	}

	/**
	 * Forces a refresh by superseding older fetches, clearing cache, and
	 * fetching new data
	 */
	async refreshUserSimFiles(): Promise<SimFileServiceResult> {
		this.invalidateInFlightFetches();
		this.clearCache();
		return this.fetchUserSimFiles();
	}

	async getNextDisplayId(): Promise<number> {
		const result = await desktopHost.getNextDisplayId();
		if (typeof result !== 'number' || !Number.isSafeInteger(result)) {
			throw new Error('Invalid next displayId response');
		}
		return result;
	}

	/**
	 * Gets preview URL for a simFile via Rust backend
	 * Always constructs R2 URL: {BUCKET_URL}/{simfileId}/preview.jpg
	 */
	async getPreviewUrl(simfileId: number): Promise<string> {
		try {
			return await desktopHost.getPreviewUrl(simfileId);
		} catch (error) {
			console.error('Failed to get preview URL for simfile', simfileId, error);
			return '';
		}
	}

	/**
	 * Gets sound preview URL for a simFile via Rust backend
	 * Always constructs R2 URL: {BUCKET_URL}/{simfileId}/preview.mp3
	 */
	async getSoundPreviewUrl(simfileId: number): Promise<string> {
		try {
			return await desktopHost.getSoundPreviewUrl(simfileId);
		} catch (error) {
			console.error('Failed to get sound preview URL for simfile', simfileId, error);
			return '';
		}
	}
}

// Export singleton instance
export const simFileService = new SimFileService();
