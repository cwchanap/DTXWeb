import { describe, expect, it } from 'vitest';
import {
	BASELINE_PUBLISHED_FILES,
	findUnmappedPublishedMigrations,
	MIGRATION_MAPPING
} from './check-migrations';

const mappedPublished = MIGRATION_MAPPING.map((entry) => entry.publishedFile);

describe('findUnmappedPublishedMigrations', () => {
	it('accepts the historical baselines plus every mapped published file', () => {
		const published = [...BASELINE_PUBLISHED_FILES, ...mappedPublished].sort();
		expect(findUnmappedPublishedMigrations(published)).toEqual([]);
	});

	it('rejects a newly added numbered Wrangler migration with no mapping (negative test)', () => {
		const published = [
			...BASELINE_PUBLISHED_FILES,
			...mappedPublished,
			'0011_some_unmapped_change.sql'
		];
		expect(findUnmappedPublishedMigrations(published)).toEqual([
			'0011_some_unmapped_change.sql'
		]);
	});

	it('rejects any unmapped top-level .sql file, numbered or not (Wrangler applies every *.sql)', () => {
		expect(
			findUnmappedPublishedMigrations([
				...BASELINE_PUBLISHED_FILES,
				...mappedPublished,
				'notes.sql'
			])
		).toEqual(['notes.sql']);
	});

	it('ignores non-SQL files in the published directory', () => {
		expect(
			findUnmappedPublishedMigrations([
				...BASELINE_PUBLISHED_FILES,
				...mappedPublished,
				'README.md'
			])
		).toEqual([]);
	});
});
