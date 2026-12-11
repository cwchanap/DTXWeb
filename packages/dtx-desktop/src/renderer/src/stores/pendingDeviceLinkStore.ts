import { writable, get } from 'svelte/store';
import type { SimfileModel } from '@dtx/common';

/**
 * A server record created moments ago whose native device-link write failed.
 * Recovery (re-persisting THIS id) must survive the details component
 * unmounting and must never hand one owner's created id to another owner or
 * workspace, so entries live in this module-level store keyed by
 * owner + workspace + song path — not in component state. Multiple songs
 * can be pending at once; a second failure never overwrites the first.
 */
export interface PendingDeviceLink {
	ownerId: string;
	workspacePath: string;
	path: string;
	simfileId: string;
	model: SimfileModel;
	messageKey: 'googleDrive.songDetails.draftSaved' | 'googleDrive.songDetails.published';
	error: string | null;
}

export const pendingDeviceLinkKey = (
	ownerId: string,
	workspacePath: string,
	path: string
): string => `${ownerId}\u0000${workspacePath}\u0000${path}`;

const store = writable<Map<string, PendingDeviceLink>>(new Map());

export const pendingDeviceLinkStore = {
	subscribe: store.subscribe,
	getFor: (ownerId: string, workspacePath: string, path: string): PendingDeviceLink | undefined =>
		get(store).get(pendingDeviceLinkKey(ownerId, workspacePath, path)),
	set: (entry: PendingDeviceLink): void => {
		const key = pendingDeviceLinkKey(entry.ownerId, entry.workspacePath, entry.path);
		store.update((map) => new Map(map).set(key, entry));
	},
	clear: (key: string): void => {
		store.update((map) => {
			const next = new Map(map);
			next.delete(key);
			return next;
		});
	},
	setError: (key: string, error: string | null): void => {
		store.update((map) => {
			const entry = map.get(key);
			if (!entry) return map;
			return new Map(map).set(key, { ...entry, error });
		});
	},
	reset: (): void => store.set(new Map())
};
