import { beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ uploadScores: vi.fn() }));
vi.mock('./desktopHost', () => ({ desktopHost: host }));

import { localChart } from '../lib/scoreTestData';
import { buildScoreUpload, uploadScores, type ScoreUploadChart } from './scoreUpload';

const uploadCharts = (count: number): ScoreUploadChart[] =>
	buildScoreUpload([
		{
			title: 'Mega Song',
			charts: Array.from({ length: count }, () => localChart('BASIC')),
			matches: Array.from({ length: count }, (_, i) => String(1000 + i))
		}
	]).charts;

/** Accepts every chart of a batch. */
const accept = async ({ charts }: { charts: unknown[] }) => ({
	success: true,
	data: { updatedCharts: charts.length, insertedScores: charts.length * 2, skipped: [] }
});

const batchSizes = () => host.uploadScores.mock.calls.map(([{ charts }]) => charts.length);

beforeEach(() => {
	host.uploadScores.mockReset().mockImplementation(accept);
});

describe('buildScoreUpload', () => {
	it('sends the record, the best score and the recent plays of each matched chart', () => {
		const recent = [{ ...localChart('BASIC').best!, isBest: false, displayOrder: 1 }];
		const played = localChart('BASIC', { recent });
		const unplayed = localChart('EXTREME', { rate: null });

		const { charts, duplicates } = buildScoreUpload([
			{ title: 'Storm', charts: [played, unplayed], matches: ['10', '12'] }
		]);

		expect(charts).toEqual([
			{ chartId: '10', ...played.aggregate, scores: [played.best, ...recent] }
		]);
		expect(duplicates).toEqual([]);
	});

	it('sends a cloud chart once and reports every chart that lost it', () => {
		const songs = ['Storm', 'Rain', 'Snow'].map((title) => ({
			title,
			charts: [localChart('BASIC')],
			matches: ['10']
		}));

		const { charts, duplicates } = buildScoreUpload(songs);

		expect(charts).toHaveLength(1);
		expect(duplicates).toEqual([
			{ chartId: '10', title: 'Rain', label: 'BASIC' },
			{ chartId: '10', title: 'Snow', label: 'BASIC' }
		]);
	});

	it('reports the played charts that found no cloud chart, unless the player chose none', () => {
		const { charts, unmatched } = buildScoreUpload([
			{
				title: 'Storm',
				charts: [
					localChart('BASIC'),
					localChart('ADVANCED'),
					localChart('EXTREME', { rate: null })
				],
				matches: ['', null, null]
			}
		]);

		expect(charts).toEqual([]);
		expect(unmatched).toEqual([{ title: 'Storm', label: 'ADVANCED' }]);
	});

	it('does not let a chart without scores take a cloud chart', () => {
		const played = localChart('BASIC');
		const { charts, duplicates } = buildScoreUpload([
			{ title: 'Storm', charts: [localChart('BASIC', { rate: null })], matches: ['10'] },
			{ title: 'Rain', charts: [played], matches: ['10'] }
		]);

		expect(charts.map(({ scores }) => scores)).toEqual([[played.best]]);
		expect(duplicates).toEqual([]);
	});
});

describe('uploadScores', () => {
	it('sends at most 100 charts at a time and adds up the results', async () => {
		expect(await uploadScores(uploadCharts(101))).toEqual({
			updated: 101,
			inserted: 202,
			skipped: [],
			failure: null
		});
		expect(batchSizes()).toEqual([100, 1]);
	});

	it('halves the batch and tries again when the server says it is too large', async () => {
		host.uploadScores.mockImplementation(async (payload: { charts: unknown[] }) =>
			payload.charts.length > 50
				? {
						success: true,
						data: {
							updatedCharts: 0,
							insertedScores: 0,
							skipped: [{ chartId: '*', reason: 'too many charts (max 50)' }]
						}
					}
				: accept(payload)
		);

		expect(await uploadScores(uploadCharts(101))).toMatchObject({ updated: 101, skipped: [] });
		expect(batchSizes()).toEqual([100, 50, 50, 1]);
	});

	it('gives up on a single chart that is still too large', async () => {
		const skipped = [{ chartId: '*', reason: 'too many charts (max 0)' }];
		host.uploadScores.mockResolvedValue({
			success: true,
			data: { updatedCharts: 0, insertedScores: 0, skipped }
		});

		expect(await uploadScores(uploadCharts(1))).toEqual({
			updated: 0,
			inserted: 0,
			skipped,
			failure: null
		});
	});

	it.each([
		['an error result', () => ({ success: false, error: 'Rate limited' }), 'Rate limited'],
		['no message', () => ({ success: false }), ''],
		[
			'a rejected command',
			() => {
				// Tauri rejects with the error text itself.
				throw 'Offline';
			},
			'Offline'
		]
	])('keeps what earlier batches sent after %s', async (_name, fail, failure) => {
		const skipped = [{ chartId: '1000', reason: 'chart not found' }];
		host.uploadScores
			.mockResolvedValueOnce({
				success: true,
				data: { updatedCharts: 99, insertedScores: 198, skipped }
			})
			.mockImplementationOnce(async () => fail());

		expect(await uploadScores(uploadCharts(101))).toEqual({
			updated: 99,
			inserted: 198,
			skipped,
			failure
		});
	});
});
