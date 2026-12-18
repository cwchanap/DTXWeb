import { describe, it, expect } from 'vitest';
import type { SimfileModel } from '@dtx/common';
import { catalogModelsWithLinkageCache, catalogRecordLabel } from './catalogRecord';

const model = (overrides: Partial<SimfileModel>): SimfileModel =>
	({
		id: 42,
		title: 'Song Title',
		artist: 'Artist Name',
		displayId: 7,
		...overrides
	}) as SimfileModel;

describe('catalogRecordLabel', () => {
	it('returns empty string for a missing id', () => {
		const map = new Map<string, SimfileModel>();
		expect(catalogRecordLabel(map, null)).toBe('');
		expect(catalogRecordLabel(map, undefined)).toBe('');
		expect(catalogRecordLabel(map, '')).toBe('');
	});

	it('falls back to the bare catalog id when the record is not loaded', () => {
		const map = new Map<string, SimfileModel>();
		expect(catalogRecordLabel(map, 'sim-123')).toBe('catalog sim-123');
	});

	it('includes display id, title and artist when the model is local', () => {
		const map = new Map<string, SimfileModel>([['42', model({})]]);
		expect(catalogRecordLabel(map, '42')).toBe('catalog 42 — #7 Song Title — Artist Name');
	});

	it('omits absent metadata parts without dropping the catalog id', () => {
		const map = new Map<string, SimfileModel>([
			['9', model({ id: 9, displayId: null, artist: '', title: 'Only Title' })]
		]);
		expect(catalogRecordLabel(map, '9')).toBe('catalog 9 — Only Title');
	});
});

describe('catalogModelsWithLinkageCache', () => {
	it('adds linkage-cache cloudSongData for catalog ids the loaded list misses', () => {
		const loaded = [model({ id: 1, title: 'Loaded', artist: 'A' })];
		const cache = {
			'/ws/song': {
				linkedSimFileId: '55',
				linkedAt: '2026-01-01T00:00:00.000Z',
				cloudSongData: { id: 55, displayId: 3, title: 'Cached', artist: 'B' }
			}
		};

		const map = catalogModelsWithLinkageCache(loaded, cache);

		expect(catalogRecordLabel(map, '1')).toBe('catalog 1 — #7 Loaded — A');
		expect(catalogRecordLabel(map, '55')).toBe('catalog 55 — #3 Cached — B');
	});

	it('keeps the loaded catalog row when both sources cover the same id', () => {
		const loaded = [model({ id: 42, title: 'Fresh', artist: 'New' })];
		const cache = {
			'/ws/song': {
				linkedSimFileId: '42',
				linkedAt: '2026-01-01T00:00:00.000Z',
				cloudSongData: { id: 42, displayId: 1, title: 'Stale', artist: 'Old' }
			}
		};

		const map = catalogModelsWithLinkageCache(loaded, cache);

		expect(catalogRecordLabel(map, '42')).toBe('catalog 42 — #7 Fresh — New');
	});

	it('ignores malformed cache entries', () => {
		const cache = {
			'no-data': null,
			'string-data': { cloudSongData: 'oops' },
			'null-data': { cloudSongData: null },
			'string-id': { cloudSongData: { id: 'abc', title: 'X' } },
			'nan-id': { cloudSongData: { id: Number.NaN, title: 'X' } },
			'bad-fields': {
				cloudSongData: { id: 9, displayId: 'seven', title: 12, artist: null }
			}
		};

		const map = catalogModelsWithLinkageCache([], cache);

		expect(map.has('9')).toBe(true);
		// Sanitized label fields: non-number displayId → null, non-string
		// title/artist → empty, so the label degrades to the bare id.
		expect(catalogRecordLabel(map, '9')).toBe('catalog 9');
		expect(map.has('abc')).toBe(false);
		expect(map.has('NaN')).toBe(false);
		expect(map.size).toBe(1);
	});
});
