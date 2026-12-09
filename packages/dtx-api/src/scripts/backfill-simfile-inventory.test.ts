import { describe, it, expect, vi } from 'vitest';
import type { R2Bucket } from '@cloudflare/workers-types';
import type { R2ObjectMeta } from '../lib/r2Files';
import { createR2CatalogObjectReader, selectCatalogPreviewKey } from './legacyCatalogMatcher';
import {
	parseBackfillArgs,
	planSongBackfill,
	runBackfill,
	type BackfillChart,
	type BackfillIo,
	type BackfillSong,
	type InventoryObject
} from './backfill-simfile-inventory';

const uploadedAt = new Date('2026-08-27T05:00:00.000Z');
const object = (key: string, size = 10): R2ObjectMeta => ({
	key,
	size,
	uploaded: uploadedAt
});

type Fixture = {
	songs: BackfillSong[];
	charts: Record<number, BackfillChart[]>;
	objects: Record<number, R2ObjectMeta[]>;
	setDefs: Record<string, string>;
	headerLevels: Record<string, number | null>;
	inventory: Record<number, InventoryObject[]>;
	previewKeys: Record<number, string | null>;
	listCharts: ReturnType<typeof vi.fn<BackfillIo['listCharts']>>;
	replaceSong: ReturnType<typeof vi.fn<BackfillIo['replaceSong']>>;
	readText: ReturnType<typeof vi.fn<BackfillIo['readText']>>;
	readHeaderLevel: ReturnType<typeof vi.fn<BackfillIo['readHeaderLevel']>>;
};

const makeIo = (fixture: Fixture): BackfillIo => ({
	listSongs: async (ids) =>
		ids?.length ? fixture.songs.filter((song) => ids.includes(song.id)) : fixture.songs,
	listCharts: fixture.listCharts,
	listInventory: async (id) => fixture.inventory[id] ?? [],
	readPreviewKey: async (id) => fixture.previewKeys[id] ?? null,
	listObjects: async (id) =>
		[...(fixture.objects[id] ?? [])].sort((a, b) =>
			a.key < b.key ? -1 : a.key > b.key ? 1 : 0
		),
	readText: fixture.readText,
	readHeaderLevel: fixture.readHeaderLevel,
	replaceSong: fixture.replaceSong
});

const makeFixture = (overrides: Partial<Fixture> = {}): Fixture => {
	const fixture: Fixture = {
		songs: [],
		charts: {},
		objects: {},
		setDefs: {},
		headerLevels: {},
		inventory: {},
		previewKeys: {},
		listCharts: vi.fn(async (ids: number[]) =>
			ids.flatMap((id) => fixture.charts[id] ?? []).map((chart) => ({ ...chart }))
		),
		replaceSong: vi.fn(async () => undefined),
		readText: vi.fn(async () => ({ status: 'missing' as const })),
		readHeaderLevel: vi.fn(async () => ({ status: 'unprobed' as const })),
		...overrides
	};
	fixture.readText.mockImplementation(async (key: string) => {
		const text = fixture.setDefs[key];
		return text == null ? { status: 'missing' as const } : { status: 'ok' as const, text };
	});
	fixture.readHeaderLevel.mockImplementation(async (key: string) => {
		if (!(key in fixture.headerLevels)) return { status: 'unprobed' as const };
		return { status: 'level' as const, level: fixture.headerLevels[key] };
	});
	fixture.replaceSong.mockImplementation(
		async (simfileId: number, objects: InventoryObject[], assignments) => {
			fixture.inventory[simfileId] = objects;
			fixture.previewKeys[simfileId] = selectCatalogPreviewKey(
				objects.map((entry) => ({ ...entry, uploaded: new Date(entry.uploaded) })),
				simfileId
			);
			fixture.charts[simfileId] = fixture.charts[simfileId].map((chart) => {
				const assignment = assignments.find(
					(candidate: { chartId: number }) => candidate.chartId === chart.id
				);
				return assignment ? { ...chart, r2Key: assignment.r2Key } : chart;
			});
		}
	);
	return fixture;
};

const multiChartFixture = (): Fixture => {
	const fixture = makeFixture({
		songs: [{ id: 10, title: 'Legacy song' }],
		objects: {
			10: [
				object('10/set.def', 5),
				object('10/BASIC.DTX', 40),
				object('10/extra.dtx', 50),
				object('10/maniac.dtx', 60),
				object('10/SUB/LEAD.DTX', 85),
				object('10/preview.mp3', 3)
			]
		},
		setDefs: {
			'10/set.def': [
				'#L1LABEL Basic Easy',
				'#L1FILE BASIC.DTX',
				'#L2LABEL Basic Multi',
				'#L2FILE extra.dtx',
				'#L3LABEL Basic Multi',
				'#L3FILE maniac.dtx',
				'#L4LABEL Extreme L6',
				'#L4FILE SUB/LEAD.DTX'
			].join('\n')
		},
		headerLevels: { '10/extra.dtx': 5, '10/maniac.dtx': 6 }
	});
	fixture.charts[10] = [
		{ id: 1, simfileId: 10, label: 'Basic Easy', level: 40, r2Key: null },
		{ id: 2, simfileId: 10, label: 'Basic Multi', level: 50, r2Key: null },
		{ id: 3, simfileId: 10, label: 'Basic Multi', level: 60, r2Key: null },
		{ id: 4, simfileId: 10, label: 'Extreme L6', level: 85, r2Key: null },
		{ id: 5, simfileId: 10, label: 'Missing Key', level: 55, r2Key: null }
	];
	return fixture;
};

describe('planSongBackfill', () => {
	it('never reinterprets fully mapped songs', () => {
		const plan = planSongBackfill(
			[{ id: 1, simfileId: 10, label: 'BSC', level: 4, r2Key: '10/declared.dtx' }],
			{ previewKey: null, chartKeys: ['10/other.dtx'] }
		);
		expect(plan).toEqual({
			simfileId: 10,
			assignments: [],
			missingChartIds: [],
			conflicts: []
		});
	});

	it('preserves matching stored keys and fails on disagreement', () => {
		const charts: BackfillChart[] = [
			{ id: 1, simfileId: 10, label: 'BSC', level: 4, r2Key: '10/a.dtx' },
			{ id: 2, simfileId: 10, label: 'ADV', level: 8, r2Key: null }
		];
		const ok = planSongBackfill(charts, {
			previewKey: null,
			chartKeys: ['10/a.dtx', '10/b.dtx']
		});
		expect(ok.assignments).toEqual([{ chartId: 2, r2Key: '10/b.dtx' }]);
		expect(ok.conflicts).toEqual([]);

		const conflict = planSongBackfill(charts, {
			previewKey: null,
			chartKeys: ['10/b.dtx', '10/c.dtx']
		});
		expect(conflict.conflicts).toEqual([
			'chart 1 keeps 10/a.dtx but the legacy matcher maps 10/b.dtx'
		]);
		// Conflicts block the per-song write; the plan still reports the rest.
		expect(conflict.assignments).toEqual([{ chartId: 2, r2Key: '10/c.dtx' }]);
	});

	it('reports duplicate key binds and baseline-missing rows', () => {
		const plan = planSongBackfill(
			[
				{ id: 1, simfileId: 10, label: 'BSC', level: 4, r2Key: null },
				{ id: 2, simfileId: 10, label: 'ADV', level: 8, r2Key: null }
			],
			{ previewKey: null, chartKeys: ['10/a.dtx', '10/a.dtx'] }
		);
		expect(plan.assignments).toEqual([{ chartId: 1, r2Key: '10/a.dtx' }]);
		expect(plan.conflicts).toEqual(['chart 2 would duplicate key 10/a.dtx']);
	});
});

describe('runBackfill', () => {
	it('is a no-write dry-run by default and maps duplicate, nested and case-variant keys', async () => {
		const fixture = multiChartFixture();
		const result = await runBackfill({
			mode: 'dry-run',
			env: 'local',
			io: makeIo(fixture)
		});

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('mode: dry-run');
		expect(result.stdout).toContain('proposed chart keys (dry run, not written): 4');
		expect(result.stdout).toContain('chart 1 -> 10/BASIC.DTX');
		expect(result.stdout).toContain('missing charts (no legacy candidate): 1');
		expect(fixture.replaceSong).not.toHaveBeenCalled();
	});

	it('identifies changed inventory metadata when row counts match', async () => {
		const fixture = multiChartFixture();
		const io = makeIo(fixture);
		const applied = await runBackfill({ mode: 'apply', env: 'local', io });
		expect(applied.exitCode).toBe(0);
		fixture.inventory[10] = fixture.inventory[10].map((entry) =>
			entry.key === '10/BASIC.DTX' ? { ...entry, size: 999 } : entry
		);

		const checked = await runBackfill({ mode: 'check', env: 'local', io });

		expect(checked.exitCode).toBe(1);
		expect(checked.stdout).toContain('changed key 10/BASIC.DTX: size is 999, expected 40');
	});

	it('applies exact keys, inventory and preview per song, then check passes', async () => {
		const fixture = multiChartFixture();
		const io = makeIo(fixture);
		const applied = await runBackfill({ mode: 'apply', env: 'local', io });
		expect(applied.exitCode).toBe(0);
		expect(applied.stdout).toContain('assigned chart keys: 4');
		expect(applied.stdout).toContain('representative chart keys: 4');

		expect(fixture.charts[10]).toEqual([
			{ id: 1, simfileId: 10, label: 'Basic Easy', level: 40, r2Key: '10/BASIC.DTX' },
			{ id: 2, simfileId: 10, label: 'Basic Multi', level: 50, r2Key: '10/extra.dtx' },
			{ id: 3, simfileId: 10, label: 'Basic Multi', level: 60, r2Key: '10/maniac.dtx' },
			{ id: 4, simfileId: 10, label: 'Extreme L6', level: 85, r2Key: '10/SUB/LEAD.DTX' },
			{ id: 5, simfileId: 10, label: 'Missing Key', level: 55, r2Key: null }
		]);
		expect(fixture.inventory[10].map((entry) => entry.key)).toEqual([
			'10/BASIC.DTX',
			'10/SUB/LEAD.DTX',
			'10/extra.dtx',
			'10/maniac.dtx',
			'10/preview.mp3',
			'10/set.def'
		]);

		const checked = await runBackfill({ mode: 'check', env: 'local', io });
		expect(checked.exitCode).toBe(0);
		expect(checked.stdout).toContain('inventory mismatches: 0');
	});

	it('is idempotent on rerun and does not rematch fully mapped songs', async () => {
		const fixture = makeFixture({
			songs: [{ id: 3, title: 'Mapped' }],
			charts: {
				3: [
					{ id: 31, simfileId: 3, label: 'BSC', level: 4, r2Key: null },
					{ id: 32, simfileId: 3, label: 'ADV', level: 8, r2Key: null }
				]
			},
			objects: { 3: [object('3/set.def'), object('3/basic.dtx'), object('3/adv.dtx')] },
			setDefs: {
				'3/set.def': [
					'#L1LABEL BSC',
					'#L1FILE basic.dtx',
					'#L2LABEL ADV',
					'#L2FILE adv.dtx'
				].join('\n')
			}
		});
		const io = makeIo(fixture);
		await runBackfill({ mode: 'apply', env: 'local', io });
		const readTextCallsAfterFirst = fixture.readText.mock.calls.length;
		const inventoryAfterFirst = [...fixture.inventory[3]];

		const rerun = await runBackfill({ mode: 'apply', env: 'local', io });

		expect(rerun.exitCode).toBe(0);
		expect(fixture.replaceSong).toHaveBeenCalledTimes(2);
		expect(fixture.readText).toHaveBeenCalledTimes(readTextCallsAfterFirst);
		expect(fixture.inventory[3]).toEqual(inventoryAfterFirst);
		expect(fixture.charts[3].map((chart) => chart.r2Key)).toEqual(['3/basic.dtx', '3/adv.dtx']);
	});

	it('resumes after an interrupted apply and re-applies completed songs safely', async () => {
		const fixture = makeFixture({
			songs: [
				{ id: 1, title: 'First' },
				{ id: 2, title: 'Second' }
			],
			charts: {
				1: [{ id: 11, simfileId: 1, label: 'BSC', level: 4, r2Key: null }],
				2: [{ id: 21, simfileId: 2, label: 'BSC', level: 4, r2Key: null }]
			},
			objects: {
				1: [object('1/basic.dtx')],
				2: [object('2/basic.dtx')]
			}
		});
		const io = makeIo(fixture);
		const baseReplace = fixture.replaceSong.getMockImplementation()!;
		let calls = 0;
		fixture.replaceSong.mockImplementation(async (...args) => {
			calls += 1;
			if (calls === 2) throw new Error('D1 timeout');
			return baseReplace(...args);
		});

		const interrupted = await runBackfill({ mode: 'apply', env: 'local', io });
		expect(interrupted.exitCode).toBe(1);
		// One SQL-predicated chart scan for the whole run, not one per song.
		expect(fixture.listCharts).toHaveBeenCalledTimes(1);
		expect(fixture.listCharts).toHaveBeenCalledWith([1, 2]);
		// The failed song contributes no committed assignments or samples.
		expect(interrupted.stdout).toContain('assigned chart keys: 1');
		expect(interrupted.stdout).toContain('chart 11 -> 1/basic.dtx');
		expect(interrupted.stdout).not.toContain('chart 21 ->');
		expect(fixture.charts[1][0].r2Key).toBe('1/basic.dtx');
		expect(fixture.charts[2][0].r2Key).toBeNull();

		const resumed = await runBackfill({ mode: 'apply', env: 'local', io });
		expect(resumed.exitCode).toBe(0);
		expect(fixture.charts[1][0].r2Key).toBe('1/basic.dtx');
		expect(fixture.charts[2][0].r2Key).toBe('2/basic.dtx');
	});

	it('keeps baseline-missing charts null and supports songs with no objects', async () => {
		const fixture = makeFixture({
			songs: [{ id: 5, title: 'Empty' }],
			charts: { 5: [{ id: 51, simfileId: 5, label: 'BSC', level: 4, r2Key: null }] },
			objects: { 5: [] }
		});
		const io = makeIo(fixture);
		const applied = await runBackfill({ mode: 'apply', env: 'local', io });

		expect(applied.exitCode).toBe(0);
		expect(applied.stdout).toContain('missing charts (no legacy candidate): 1');
		expect(fixture.replaceSong).toHaveBeenCalledWith(5, [], []);
		expect(fixture.charts[5][0].r2Key).toBeNull();
		expect((await runBackfill({ mode: 'check', env: 'local', io })).exitCode).toBe(0);
	});

	it('fails check when inventory or chart assignments are not applied and writes nothing', async () => {
		const fixture = multiChartFixture();
		const io = makeIo(fixture);
		const checked = await runBackfill({ mode: 'check', env: 'local', io });

		expect(checked.exitCode).toBe(1);
		expect(checked.stdout).toContain('mismatch: simfile 10: inventory has 0 rows, expected 6');
		expect(checked.stdout).toContain('4 chart key(s) not assigned');
		expect(fixture.replaceSong).not.toHaveBeenCalled();
	});

	it('blocks a song on a stored-key disagreement without writing', async () => {
		const fixture = makeFixture({
			songs: [{ id: 7, title: 'Conflict' }],
			charts: {
				7: [
					{ id: 71, simfileId: 7, label: 'BSC', level: 4, r2Key: '7/declared.dtx' },
					{ id: 72, simfileId: 7, label: 'ADV', level: 8, r2Key: null }
				]
			},
			objects: {
				7: [object('7/set.def'), object('7/basic.dtx'), object('7/adv.dtx')]
			},
			setDefs: {
				'7/set.def': [
					'#L1LABEL BSC',
					'#L1FILE basic.dtx',
					'#L2LABEL ADV',
					'#L2FILE adv.dtx'
				].join('\n')
			}
		});
		const result = await runBackfill({ mode: 'apply', env: 'local', io: makeIo(fixture) });

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('keeps 7/declared.dtx but the legacy matcher maps');
		// A conflict-skipped song commits nothing, so it reports no assignment.
		expect(result.stdout).toContain('assigned chart keys: 0');
		expect(result.stdout).not.toContain('chart 72 ->');
		expect(fixture.replaceSong).not.toHaveBeenCalled();
	});

	it('writes nothing when a listed set.def read fails', async () => {
		const fixture = multiChartFixture();
		fixture.readText.mockResolvedValue({ status: 'failed', error: 'R2 read timeout' });
		const result = await runBackfill({ mode: 'apply', env: 'local', io: makeIo(fixture) });

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('set.def read failed (10/set.def): R2 read timeout');
		// Filename-order fallback is never persisted from a failed read.
		expect(fixture.replaceSong).not.toHaveBeenCalled();
		expect(fixture.charts[10].every((chart) => chart.r2Key === null)).toBe(true);
	});

	it('writes nothing when the actual reader rejects malformed set.def bytes', async () => {
		const fixture = multiChartFixture();
		// BOM + partial directive + an invalid UTF-8 continuation byte. A
		// non-fatal decoder returns replacement characters and no NUL, which
		// used to leave the matcher free to pair by filename.
		const malformed = new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x4c, 0x31, 0x80]);
		const bucket = {
			get: vi.fn(async (key: string) => ({
				key,
				etag: 'listed-etag',
				arrayBuffer: async () => malformed.buffer
			}))
		} as unknown as R2Bucket;
		const reader = createR2CatalogObjectReader(bucket);
		const io: BackfillIo = {
			...makeIo(fixture),
			readText: reader.readText,
			readHeaderLevel: reader.readHeaderLevel
		};

		const result = await runBackfill({ mode: 'apply', env: 'local', io });

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('set.def read failed (10/set.def)');
		expect(result.stderr).toContain('not valid');
		expect(fixture.replaceSong).not.toHaveBeenCalled();
		expect(fixture.charts[10].every((chart) => chart.r2Key === null)).toBe(true);
	});

	it('writes nothing when a listed set.def disappears between list and read', async () => {
		const fixture = multiChartFixture();
		fixture.readText.mockResolvedValue({ status: 'missing' });
		const result = await runBackfill({ mode: 'apply', env: 'local', io: makeIo(fixture) });

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('set.def disappeared after listing (10/set.def)');
		expect(fixture.replaceSong).not.toHaveBeenCalled();
	});

	it('writes nothing when a chart head read fails', async () => {
		const fixture = multiChartFixture();
		fixture.readText.mockResolvedValue({
			status: 'ok',
			text: '#L1LABEL Basic Multi\n#L1FILE extra.dtx\n#L2LABEL Basic Multi\n#L2FILE maniac.dtx\n'
		});
		fixture.readHeaderLevel.mockResolvedValue({
			status: 'failed',
			error: 'etag changed between listing and read'
		});
		const result = await runBackfill({ mode: 'apply', env: 'local', io: makeIo(fixture) });

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain('catalog read failed for simfile 10');
		expect(fixture.replaceSong).not.toHaveBeenCalled();
	});

	it('fails check when the stored preview key is stale even with correct inventory', async () => {
		const fixture = multiChartFixture();
		const io = makeIo(fixture);
		expect((await runBackfill({ mode: 'apply', env: 'local', io })).exitCode).toBe(0);
		expect(fixture.previewKeys[10]).toBe('10/preview.mp3');

		fixture.previewKeys[10] = '10/assets/stale.mp3';
		const checked = await runBackfill({ mode: 'check', env: 'local', io });

		expect(checked.exitCode).toBe(1);
		expect(checked.stdout).toContain(
			'mismatch: simfile 10: preview key is 10/assets/stale.mp3, expected 10/preview.mp3'
		);
	});

	it('excludes only the prefix placeholder from inventory, keeping nested marker keys', async () => {
		const fixture = makeFixture({
			songs: [{ id: 8, title: 'Placeholders' }],
			charts: { 8: [{ id: 81, simfileId: 8, label: 'BSC', level: 4, r2Key: null }] },
			objects: {
				8: [object('8/'), object('8/basic.dtx'), object('8/sub/'), object('8/sub/c.dtx')]
			}
		});
		const applied = await runBackfill({ mode: 'apply', env: 'local', io: makeIo(fixture) });

		expect(applied.exitCode).toBe(0);
		expect(fixture.inventory[8].map((entry) => entry.key)).toEqual([
			'8/basic.dtx',
			'8/sub/',
			'8/sub/c.dtx'
		]);
	});

	it('passes optional simfile IDs to the song scan', async () => {
		const fixture = multiChartFixture();
		const io = makeIo(fixture);
		const result = await runBackfill({
			mode: 'dry-run',
			env: 'local',
			simfileIds: [10],
			io
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain('songs: 1');
	});
});

describe('parseBackfillArgs', () => {
	it('defaults to dry-run and requires an explicit environment', () => {
		expect(() => parseBackfillArgs([])).toThrow('--env=local|pre-prod|production is required');
		expect(parseBackfillArgs(['--env=local'])).toEqual({ mode: 'dry-run', env: 'local' });
		expect(parseBackfillArgs(['--env=pre-prod', '--apply', '--ids=1,2'])).toEqual({
			mode: 'apply',
			env: 'pre-prod',
			ids: [1, 2]
		});
	});

	it('rejects conflicting modes, unknown environments, and invalid ids', () => {
		expect(() => parseBackfillArgs(['--env=local', '--apply', '--check'])).toThrow(
			'--apply and --check are mutually exclusive'
		);
		expect(() => parseBackfillArgs(['--env=staging'])).toThrow('Unknown environment: staging');
		expect(() => parseBackfillArgs(['--env=local', '--ids=0'])).toThrow(
			'--ids must be positive integers'
		);
		expect(() => parseBackfillArgs(['--env=local', '--ids='])).toThrow(
			'--ids must be positive integers'
		);
	});
});
