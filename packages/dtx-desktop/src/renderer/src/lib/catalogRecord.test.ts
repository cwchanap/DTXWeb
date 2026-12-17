import { describe, it, expect } from 'vitest';
import type { SimfileModel } from '@dtx/common';
import { catalogRecordLabel } from './catalogRecord';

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
