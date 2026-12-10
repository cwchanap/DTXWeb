// @vitest-environment node
//
// Real-DB integration test for the score upsert/replace path. Unlike queries.test.ts
// (fully mock-based), this file spins up a Miniflare D1 instance (real SQLite
// under the hood), runs the actual D1 migrations, and exercises
// upsertChartScoreAndReplaceScores end-to-end: the transactional replace, the
// subquery chart_score_id resolution, and the CHECK / partial-unique
// constraints from 0002_scores.sql.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Real D1 batches and Miniflare migration setup can exceed Vitest's 5s/10s
// defaults when the full 33-file suite runs in parallel.
const getUserChartScoreForTest = async (db: D1Database, userId: string, chartId: number) =>
	(await listUserChartScores(db, userId, [chartId])).get(chartId) ?? null;

vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });
import {
	upsertChartScoreAndReplaceScores,
	listUserScoredSimfiles,
	listUserChartScores,
	getChartVisibilityBatch,
	updateSimfile,
	updateSimfileDriveFile,
	getSimfile,
	getSimfileOwner,
	listSimfiles,
	searchSimfiles,
	getNextDisplayId,
	createSimfile,
	createDtxFiles,
	deleteSimfile,
	getUserProfile,
	upsertUserProfile,
	createDrizzleDb,
	upsertSimfileObject,
	listSimfileObjects,
	listSimfileContentExistence,
	buildPreviewKeyUpdate,
	buildSimfileObjectUpsert,
	replaceSimfileObjects,
	listChartsWithObjects
} from './queries';
import type { D1Database } from '@cloudflare/workers-types';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');

// Read the migration files once. They create the full schema including
// CHECK constraints and partial unique indexes that Drizzle's schema.ts cannot
// express (idx_scores_one_best, idx_scores_display_order), plus the
// (user_id, updated_at) recency-sort index from 0003.
// Strip `--` comment lines and split on `;` because D1's exec() rejects
// multi-line statements and standalone comment lines.
const stripComments = (sql: string): string =>
	sql
		.split('\n')
		.filter((line) => !line.trim().startsWith('--'))
		.join('\n');

const splitStatements = (sql: string): string[] =>
	sql
		.split(';')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);

const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
	.filter((fileName) => /^\d{4}_.+\.sql$/.test(fileName))
	.sort()
	.map((fileName) => ({
		fileName,
		statements: splitStatements(
			stripComments(readFileSync(join(MIGRATIONS_DIR, fileName), 'utf8'))
		)
	}));

let mf: Miniflare;
let db: D1Database;

beforeAll(async () => {
	mf = new Miniflare({
		modules: [
			{
				type: 'ESModule',
				path: 'index.js',
				contents: 'export default { async fetch() { return new Response("ok"); } }'
			}
		],
		d1Databases: ['TEST_DB']
	});
	db = await mf.getD1Database('TEST_DB');
});

afterAll(async () => {
	await mf.dispose();
});

// Reset the schema + seed a simfile and a dtx_files chart before each test so
// tests are isolated. The chart (dtx_files.id = 1) is the target for all
// upsert calls (chartId = 1).
const runMigration = async (statements: string[]) => {
	// D1 batches execute in list order and roll back the sequence on failure.
	// Keep each migration statement distinct while avoiding one IPC round trip
	// per statement under the full monorepo test load.
	await db.batch(statements.map((stmt) => db.prepare(stmt)));
};

const runMigrations = async () => {
	for (const migration of MIGRATIONS) {
		await runMigration(migration.statements);
	}
};

const migrationNamed = (fileName: string) => {
	const migration = MIGRATIONS.find((candidate) => candidate.fileName === fileName);
	if (!migration) throw new Error(`Missing migration: ${fileName}`);
	return migration;
};

const runMigrationsThrough = async (lastFileName: string) => {
	for (const migration of MIGRATIONS) {
		await runMigration(migration.statements);
		if (migration.fileName === lastFileName) return;
	}
	throw new Error(`Migration not reached: ${lastFileName}`);
};

const resetSchema = async () => {
	// Drop child tables before their referenced parents so this remains valid
	// if the test database enforces foreign keys.
	await db.batch(
		[
			'account',
			'session',
			'scores',
			'chart_scores',
			'dtx_files',
			'simfile_objects',
			'user_profiles',
			'simfiles',
			'device_code',
			'rate_limit',
			'user',
			'verification'
		].map((table) => db.prepare(`DROP TABLE IF EXISTS \`${table}\``))
	);
};

beforeEach(async () => {
	// Drop tables so each test starts clean.
	await resetSchema();
	await runMigrations();

	await db
		.prepare('INSERT INTO simfiles (title, artist, bpm, user_id) VALUES (?, ?, ?, ?)')
		.bind('Test Song', 'Test Artist', 120, 'user-1')
		.run();
	await db
		.prepare('INSERT INTO dtx_files (label, level, simfile_id) VALUES (?, ?, ?)')
		.bind('BASIC', 5, 1)
		.run();
});

const scoreInput = (
	overrides: Partial<{
		isBest: boolean;
		score: number | null;
		achievementRate: number | null;
		rankLabel: string | null;
		cleared: boolean | null;
		perfect: number | null;
		great: number | null;
		good: number | null;
		poor: number | null;
		miss: number | null;
		performedAt: string | null;
		displayOrder: number | null;
	}> = {}
) => ({
	isBest: false,
	score: null,
	achievementRate: null,
	rankLabel: null,
	cleared: null,
	perfect: null,
	great: null,
	good: null,
	poor: null,
	miss: null,
	performedAt: null,
	displayOrder: null,
	...overrides
});

const defaultChartScoreFields = {
	fullCombo: false,
	maxCombo: 0,
	bestAchievementRate: null,
	bestRankLabel: null,
	lastPlayedAt: null
};

describe('Google Drive file migration and owner-constrained update (real D1)', () => {
	it('applies every numbered migration through 0009 once and starts the Drive ID as NULL', async () => {
		expect(MIGRATIONS.map((migration) => migration.fileName)).toEqual([
			'0001_initial_schema.sql',
			'0002_scores.sql',
			'0003_chart_scores_user_updated_index.sql',
			'0004_normalize_legacy_dtx_file_levels.sql',
			'0005_fix_level_decoding_formula.sql',
			'0006_google_drive_file_id.sql',
			'0007_score_semantics.sql',
			'0008_better_auth.sql',
			'0009_simfile_inventory.sql'
		]);

		const row = await db
			.prepare('SELECT google_drive_file_id FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{ google_drive_file_id: string | null }>();
		expect(row?.google_drive_file_id).toBeNull();
	});

	it('persists the Drive ID and download URL for the owner', async () => {
		const updated = await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'drive-file-123',
			downloadUrl: 'https://drive.google.com/uc?id=drive-file-123'
		});
		expect(updated.googleDriveFileId).toBe('drive-file-123');
		expect(updated.downloadUrl).toBe('https://drive.google.com/uc?id=drive-file-123');

		const persisted = await db
			.prepare('SELECT google_drive_file_id, download_url FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{ google_drive_file_id: string | null; download_url: string | null }>();
		expect(persisted).toEqual({
			google_drive_file_id: 'drive-file-123',
			download_url: 'https://drive.google.com/uc?id=drive-file-123'
		});
	});

	it('rejects a wrong owner and missing row without changing the original metadata', async () => {
		await expect(
			updateSimfileDriveFile(db, 1, 'user-2', {
				googleDriveFileId: 'other-users-file',
				downloadUrl: 'https://drive.google.com/uc?id=other-users-file'
			})
		).rejects.toThrow('Simfile not found');
		await expect(
			updateSimfileDriveFile(db, 99, 'user-1', {
				googleDriveFileId: 'missing-file',
				downloadUrl: 'https://drive.google.com/uc?id=missing-file'
			})
		).rejects.toThrow('Simfile not found');

		const row = await db
			.prepare('SELECT google_drive_file_id, download_url FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{ google_drive_file_id: string | null; download_url: string | null }>();
		expect(row).toEqual({ google_drive_file_id: null, download_url: null });
	});

	it('applies the patch when expectNoExistingDriveFile matches a NULL binding', async () => {
		const updated = await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'first-upload-file',
			downloadUrl: 'https://drive.google.com/uc?id=first-upload-file',
			expectNoExistingDriveFile: true
		});
		expect(updated.googleDriveFileId).toBe('first-upload-file');
	});

	it('rejects a FirstUpload guard when the row already has a Drive binding', async () => {
		// Simulate another device having already established a binding.
		await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'device-b-file-y',
			downloadUrl: 'https://drive.google.com/uc?id=device-b-file-y'
		});
		// A FirstUpload guard (expectNoExistingDriveFile) must fail because the
		// binding is no longer NULL. The row still exists, so the guard
		// failure is distinguishable from a genuine deletion.
		await expect(
			updateSimfileDriveFile(db, 1, 'user-1', {
				googleDriveFileId: 'stale-device-a-file',
				downloadUrl: 'https://drive.google.com/uc?id=stale-device-a-file',
				expectNoExistingDriveFile: true
			})
		).rejects.toThrow('Drive binding mismatch');

		// The newer binding is preserved.
		const row = await db
			.prepare('SELECT google_drive_file_id FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{ google_drive_file_id: string | null }>();
		expect(row?.google_drive_file_id).toBe('device-b-file-y');
	});

	it('applies the patch when expectedPreviousDriveFileId matches the current binding', async () => {
		// Establish an initial binding.
		await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'initial-file',
			downloadUrl: 'https://drive.google.com/uc?id=initial-file'
		});
		// An ExplicitReplacement guard expecting that exact ID must succeed.
		const updated = await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'replacement-file',
			downloadUrl: 'https://drive.google.com/uc?id=replacement-file',
			expectedPreviousDriveFileId: 'initial-file'
		});
		expect(updated.googleDriveFileId).toBe('replacement-file');
	});

	it('rejects an ExplicitReplacement guard when the binding changed to a different file', async () => {
		// Establish an initial binding.
		await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'initial-file',
			downloadUrl: 'https://drive.google.com/uc?id=initial-file'
		});
		// Another device replaces the file.
		await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'device-b-file-y',
			downloadUrl: 'https://drive.google.com/uc?id=device-b-file-y'
		});
		// A guard expecting the stale 'initial-file' must fail. The row
		// still exists with a different binding, so the guard failure is
		// distinguishable from a genuine deletion.
		await expect(
			updateSimfileDriveFile(db, 1, 'user-1', {
				googleDriveFileId: 'stale-device-a-file',
				downloadUrl: 'https://drive.google.com/uc?id=stale-device-a-file',
				expectedPreviousDriveFileId: 'initial-file'
			})
		).rejects.toThrow('Drive binding mismatch');

		const row = await db
			.prepare('SELECT google_drive_file_id FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{ google_drive_file_id: string | null }>();
		expect(row?.google_drive_file_id).toBe('device-b-file-y');
	});

	it('rejects a second direct application of 0006 because Wrangler records applied migrations', async () => {
		const migration = MIGRATIONS.find(
			(candidate) => candidate.fileName === '0006_google_drive_file_id.sql'
		);
		expect(migration).toBeDefined();
		await expect(runMigration(migration!.statements)).rejects.toThrow(/duplicate column name/);
	});
});

describe('0007 score semantics migration (real D1)', () => {
	it('0007 relocates chart records and canonicalizes the best row', async () => {
		await resetSchema();

		await runMigrationsThrough('0006_google_drive_file_id.sql');

		await db
			.prepare('INSERT INTO simfiles (title, artist, bpm, user_id) VALUES (?, ?, ?, ?)')
			.bind('Migration Song', 'Artist', 120, 'user-1')
			.run();
		await db
			.prepare('INSERT INTO dtx_files (label, level, simfile_id) VALUES (?, ?, ?)')
			.bind('BASIC', 50, 1)
			.run();
		await db
			.prepare(
				'INSERT INTO chart_scores (chart_id, user_id, play_count, clear_count) VALUES (?, ?, ?, ?)'
			)
			.bind(1, 'user-1', 7, 4)
			.run();

		const chartScore = await db
			.prepare('SELECT id FROM chart_scores WHERE chart_id = ? AND user_id = ?')
			.bind(1, 'user-1')
			.first<{ id: number }>();

		await db
			.prepare(
				`INSERT INTO scores
				 (chart_score_id, is_best, score, achievement_rate, rank_label,
				  full_combo, cleared, max_combo, perfect, great, good, poor, miss,
				  performed_at, display_order)
				 VALUES (?, 1, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, NULL)`
			)
			.bind(
				chartScore!.id,
				987654,
				96.25,
				'SS',
				812,
				700,
				80,
				20,
				8,
				4,
				'2026-08-14T13:00:00Z'
			)
			.run();

		const before = await db
			.prepare('SELECT id FROM scores WHERE chart_score_id = ? AND is_best = 1')
			.bind(chartScore!.id)
			.first<{ id: number }>();

		await runMigration(migrationNamed('0007_score_semantics.sql').statements);

		const migratedChart = await db
			.prepare(
				`SELECT full_combo, max_combo, best_achievement_rate,
				        best_rank_label, last_played_at
				 FROM chart_scores WHERE id = ?`
			)
			.bind(chartScore!.id)
			.first<{
				full_combo: number;
				max_combo: number;
				best_achievement_rate: number | null;
				best_rank_label: string | null;
				last_played_at: string | null;
			}>();

		expect(migratedChart).toEqual({
			full_combo: 1,
			max_combo: 812,
			best_achievement_rate: 96.25,
			best_rank_label: 'SS',
			last_played_at: '2026-08-14T13:00:00Z'
		});

		const migratedBest = await db
			.prepare(
				`SELECT id, score, achievement_rate, rank_label, cleared,
				        perfect, great, good, poor, miss, performed_at, display_order
				 FROM scores WHERE chart_score_id = ? AND is_best = 1`
			)
			.bind(chartScore!.id)
			.first<Record<string, unknown>>();

		expect(migratedBest).toMatchObject({
			id: before!.id,
			score: 987654,
			achievement_rate: null,
			rank_label: null,
			cleared: null,
			perfect: 700,
			great: 80,
			good: 20,
			poor: 8,
			miss: 4,
			performed_at: null,
			display_order: null
		});

		const sequence = await db
			.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'scores'`)
			.first<{ seq: number }>();
		expect(sequence!.seq).toBeGreaterThanOrEqual(before!.id);
	});
});

// Regression test for the cross-device race where Device A reads a row with
// no Drive binding, Device B atomically binds file Y / URL-Y, and Device A
// then runs a generic updateSimfile containing a stale URL-X. The SQL
// UPDATE must preserve URL-Y when google_drive_file_id is non-NULL, while
// still applying the other metadata fields Device A sent.
describe('updateSimfile preserves the Drive URL invariant (real D1)', () => {
	it('does not overwrite a Drive-bound download_url with a stale URL from a generic update', async () => {
		// Device B establishes a Drive binding (file Y / URL-Y).
		await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'device-b-file-y',
			downloadUrl: 'https://drive.google.com/uc?id=device-b-file-y'
		});

		// Device A's already-prepared generic update carries a stale URL-X
		// (cached from before the binding existed) plus a real metadata
		// change. The CASE expression in updateSimfile must keep URL-Y.
		const updated = await updateSimfile(db, 1, {
			title: 'Updated Title',
			downloadUrl: 'https://ext.example/stale-url-x'
		});

		expect(updated.title).toBe('Updated Title');
		expect(updated.googleDriveFileId).toBe('device-b-file-y');
		expect(updated.downloadUrl).toBe('https://drive.google.com/uc?id=device-b-file-y');

		// Verify persistence — the binding pair is intact.
		const persisted = await db
			.prepare('SELECT google_drive_file_id, download_url, title FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{
				google_drive_file_id: string | null;
				download_url: string | null;
				title: string;
			}>();
		expect(persisted).toEqual({
			google_drive_file_id: 'device-b-file-y',
			download_url: 'https://drive.google.com/uc?id=device-b-file-y',
			title: 'Updated Title'
		});
	});

	it('still applies download_url when the row has no Drive binding', async () => {
		// No binding exists — the CASE branch assigns the supplied URL.
		const updated = await updateSimfile(db, 1, {
			downloadUrl: 'https://ext.example/manual-url'
		});
		expect(updated.downloadUrl).toBe('https://ext.example/manual-url');
		expect(updated.googleDriveFileId).toBeNull();

		const persisted = await db
			.prepare('SELECT google_drive_file_id, download_url FROM simfiles WHERE id = ?')
			.bind(1)
			.first<{ google_drive_file_id: string | null; download_url: string | null }>();
		expect(persisted).toEqual({
			google_drive_file_id: null,
			download_url: 'https://ext.example/manual-url'
		});
	});

	it('clears download_url via a generic update only when no binding exists', async () => {
		// No binding — explicitly clearing download_url is permitted.
		const updated = await updateSimfile(db, 1, { downloadUrl: null });
		expect(updated.downloadUrl).toBeNull();
		expect(updated.googleDriveFileId).toBeNull();
	});

	it('does not clear a Drive-bound download_url via a generic update sending null', async () => {
		// Establish a binding, then attempt to null out download_url with a
		// generic update. The CASE expression must preserve the Drive URL.
		await updateSimfileDriveFile(db, 1, 'user-1', {
			googleDriveFileId: 'device-b-file-y',
			downloadUrl: 'https://drive.google.com/uc?id=device-b-file-y'
		});

		const updated = await updateSimfile(db, 1, { downloadUrl: null });
		expect(updated.googleDriveFileId).toBe('device-b-file-y');
		expect(updated.downloadUrl).toBe('https://drive.google.com/uc?id=device-b-file-y');
	});
});

describe('upsertChartScoreAndReplaceScores (real D1)', () => {
	it('inserts a chart_score and its scores in one batch', async () => {
		const result = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 10,
			clearCount: 4,
			fullCombo: true,
			maxCombo: 812,
			bestAchievementRate: 96.25,
			bestRankLabel: 'SS',
			lastPlayedAt: '2026-08-14T13:00:00Z',
			scores: [
				scoreInput({ isBest: true, score: 950000 }),
				scoreInput({ isBest: false, achievementRate: 82.4, displayOrder: 1 })
			]
		});

		expect(result.chartId).toBe(1);
		expect(result.userId).toBe('user-1');
		expect(result.playCount).toBe(10);
		expect(result.clearCount).toBe(4);
		expect(result.fullCombo).toBe(1);
		expect(result.maxCombo).toBe(812);
		expect(result.bestAchievementRate).toBe(96.25);
		expect(result.bestRankLabel).toBe('SS');
		expect(result.lastPlayedAt).toBe('2026-08-14T13:00:00Z');

		// Verify the scores were inserted via the subquery resolution.
		const fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched).not.toBeNull();
		expect(fetched!.scores).toHaveLength(2);
		// is_best DESC ordering: best row first.
		expect(fetched!.scores[0].isBest).toBe(1);
		expect(fetched!.scores[0].score).toBe(950000);
		expect(fetched!.scores[1].isBest).toBe(0);
		expect(fetched!.scores[1].displayOrder).toBe(1);
	});

	it('replaces old scores when called again (old scores gone, new present)', async () => {
		// First upsert: 2 scores.
		await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 10,
			clearCount: 4,
			...defaultChartScoreFields,
			scores: [
				scoreInput({ isBest: true, score: 950000 }),
				scoreInput({ isBest: false, displayOrder: 1, achievementRate: 80.0 }),
				scoreInput({ isBest: false, displayOrder: 2, achievementRate: 70.0 })
			]
		});

		let fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched!.scores).toHaveLength(3);

		// Second upsert: 1 score (replace). The 3 old scores must be deleted.
		const result = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 15,
			clearCount: 8,
			...defaultChartScoreFields,
			scores: [scoreInput({ isBest: true, score: 990000 })]
		});

		expect(result.playCount).toBe(15);
		expect(result.clearCount).toBe(8);

		fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched!.scores).toHaveLength(1);
		expect(fetched!.scores[0].score).toBe(990000);
		expect(fetched!.scores[0].achievementRate).toBeNull();
	});

	it('upserts the chart_scores aggregate on conflict (same user + chart)', async () => {
		// First insert creates the chart_scores row.
		const first = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 5,
			clearCount: 2,
			...defaultChartScoreFields,
			scores: []
		});
		expect(first.playCount).toBe(5);

		// Second call with same (user, chart) hits ON CONFLICT -> UPDATE.
		const second = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 20,
			clearCount: 10,
			...defaultChartScoreFields,
			scores: []
		});
		expect(second.id).toBe(first.id); // same row, updated
		expect(second.playCount).toBe(20);
		expect(second.clearCount).toBe(10);

		// Only one chart_scores row exists (unique index enforced).
		const rows = await db
			.prepare('SELECT COUNT(*) AS cnt FROM chart_scores WHERE user_id = ? AND chart_id = ?')
			.bind('user-1', 1)
			.first<{ cnt: number }>();
		expect(rows!.cnt).toBe(1);
	});

	it('TOCTOU: chart deleted after seeding chart_scores is a true no-op (no partial write)', async () => {
		// Simulate the production TOCTOU orphan: chart_scores exists for a
		// chart that was deleted from dtx_files, and D1's FK cascade didn't
		// fire (the documented production behavior — see 0002_scores.sql).
		// Miniflare's D1 enforces FKs and doesn't support PRAGMA foreign_keys,
		// so recreate chart_scores without the FK constraint to match the
		// production orphan state.
		await db.exec('DROP TABLE scores');
		await db.exec('DROP TABLE chart_scores');
		await db.exec(
			'CREATE TABLE chart_scores (' +
				'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
				'chart_id INTEGER NOT NULL, user_id TEXT NOT NULL, ' +
				'play_count INTEGER NOT NULL DEFAULT 0 CHECK (play_count >= 0), ' +
				'clear_count INTEGER NOT NULL DEFAULT 0 CHECK (clear_count >= 0 AND clear_count <= play_count), ' +
				'full_combo INTEGER NOT NULL DEFAULT 0 CHECK (full_combo IN (0, 1)), ' +
				'max_combo INTEGER NOT NULL DEFAULT 0 CHECK (max_combo >= 0), ' +
				'best_achievement_rate REAL CHECK (best_achievement_rate IS NULL OR (best_achievement_rate >= 0 AND best_achievement_rate <= 100)), ' +
				"best_rank_label TEXT CHECK (best_rank_label IS NULL OR best_rank_label IN ('SS','S','A','B','C','D','E','F')), " +
				'last_played_at TEXT, ' +
				"created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), " +
				"updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))"
		);
		await db.exec(
			'CREATE UNIQUE INDEX idx_chart_scores_user_chart ON chart_scores(user_id, chart_id)'
		);
		await db.exec('CREATE INDEX idx_chart_scores_chart ON chart_scores(chart_id)');
		await db.exec(
			'CREATE TABLE scores (' +
				'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
				'chart_score_id INTEGER NOT NULL, ' +
				'is_best INTEGER NOT NULL DEFAULT 0 CHECK (is_best IN (0, 1)), ' +
				'score INTEGER CHECK (score IS NULL OR score >= 0), ' +
				'achievement_rate REAL CHECK (achievement_rate IS NULL OR (achievement_rate >= 0 AND achievement_rate <= 100)), ' +
				"rank_label TEXT CHECK (rank_label IS NULL OR rank_label IN ('SS','S','A','B','C','D','E','F')), " +
				'cleared INTEGER CHECK (cleared IS NULL OR cleared IN (0, 1)), ' +
				'perfect INTEGER CHECK (perfect IS NULL OR perfect >= 0), ' +
				'great INTEGER CHECK (great IS NULL OR great >= 0), ' +
				'good INTEGER CHECK (good IS NULL OR good >= 0), ' +
				'poor INTEGER CHECK (poor IS NULL OR poor >= 0), ' +
				'miss INTEGER CHECK (miss IS NULL OR miss >= 0), ' +
				'performed_at TEXT, ' +
				'display_order INTEGER CHECK (display_order IS NULL OR (display_order >= 1 AND display_order <= 5)), ' +
				"created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), " +
				'CHECK (is_best = 0 OR (achievement_rate IS NULL AND rank_label IS NULL AND cleared IS NULL AND performed_at IS NULL AND display_order IS NULL)))'
		);
		await db.exec('CREATE INDEX idx_scores_chart_score ON scores(chart_score_id)');
		await db.exec(
			'CREATE UNIQUE INDEX idx_scores_one_best ON scores(chart_score_id) WHERE is_best = 1'
		);
		await db.exec(
			'CREATE UNIQUE INDEX idx_scores_display_order ON scores(chart_score_id, display_order) WHERE display_order IS NOT NULL'
		);

		// Seed the orphan: chart_scores + scores for chart 1, then delete
		// dtx_files (no cascade since chart_scores has no FK).
		await db
			.prepare(
				'INSERT INTO chart_scores (chart_id, user_id, play_count, clear_count, full_combo, max_combo, best_achievement_rate, best_rank_label, last_played_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
			)
			.bind(
				1,
				'user-1',
				5,
				2,
				0,
				0,
				null,
				null,
				null,
				'2026-01-01T00:00:00Z',
				'2026-01-01T00:00:00Z'
			)
			.run();
		const chartScoreRow = await db
			.prepare('SELECT id FROM chart_scores WHERE user_id = ? AND chart_id = ?')
			.bind('user-1', 1)
			.first<{ id: number }>();
		const csId = chartScoreRow!.id;
		await db
			.prepare(
				'INSERT INTO scores (chart_score_id, is_best, score, achievement_rate, display_order) VALUES (?, 1, ?, ?, NULL)'
			)
			.bind(csId, 900000, null)
			.run();
		await db
			.prepare(
				'INSERT INTO scores (chart_score_id, is_best, score, achievement_rate, display_order) VALUES (?, 0, NULL, ?, 1)'
			)
			.bind(csId, 80.0)
			.run();
		await db.prepare('DELETE FROM dtx_files WHERE id = 1').run();

		// The upsert must throw (so the caller reports "write failed"). The
		// visibility-gated INSERT ... SELECT now yields zero rows because the
		// dtx_files row is gone, and the child delete/inserts are also no-ops,
		// so the batch commits no changes and the JS code throws
		// "Failed to upsert chart_score" (this is not a constraint rollback).
		// The orphaned chart_scores aggregate and its scores must remain
		// untouched — no partial write either way.
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 1,
				userId: 'user-1',
				playCount: 99,
				clearCount: 99,
				...defaultChartScoreFields,
				scores: [scoreInput({ isBest: true, score: 999999 })]
			})
		).rejects.toThrow();

		// The orphaned chart_scores aggregate must be unchanged (play_count
		// still 5, not 99 — the upsert was a no-op).
		const after = await db
			.prepare('SELECT * FROM chart_scores WHERE user_id = ? AND chart_id = ?')
			.bind('user-1', 1)
			.first<{ play_count: number; clear_count: number }>();
		expect(after).not.toBeNull();
		expect(after!.play_count).toBe(5);
		expect(after!.clear_count).toBe(2);

		// The original 2 scores must still be there (DELETE was a no-op).
		const fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched).not.toBeNull();
		expect(fetched!.scores).toHaveLength(2);
		expect(fetched!.scores[0].score).toBe(900000);
	});

	it('TOCTOU: unpublished chart owned by another user rejects the write (visibility gate)', async () => {
		// Seed a second chart owned by user-2, unpublished. The caller
		// (user-1) is neither the owner nor is the chart published, so the
		// visibility predicate threaded into the write transaction must reject
		// it — mirroring the pre-write visibility check in score.ts so a chart
		// unpublished between that check and this batch cannot be scored by a
		// non-owner.
		await db
			.prepare(
				'INSERT INTO simfiles (title, artist, bpm, user_id, is_published) VALUES (?, ?, ?, ?, ?)'
			)
			.bind('Other User Song', 'Artist', 120, 'user-2', 0)
			.run();
		await db
			.prepare('INSERT INTO dtx_files (label, level, simfile_id) VALUES (?, ?, ?)')
			.bind('BASIC', 5, 2)
			.run();

		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 2,
				userId: 'user-1',
				playCount: 1,
				clearCount: 1,
				...defaultChartScoreFields,
				scores: [scoreInput({ isBest: true, score: 900000 })]
			})
		).rejects.toThrow();

		// No chart_scores row was created for the non-owner caller.
		const row = await db
			.prepare('SELECT * FROM chart_scores WHERE user_id = ? AND chart_id = ?')
			.bind('user-1', 2)
			.first();
		expect(row).toBeNull();
	});

	it('still writes for the OWNER of an unpublished chart (ownership satisfies visibility)', async () => {
		// The seeded simfile is owned by user-1 and defaults to unpublished.
		// The owner must still be able to score their own unpublished chart.
		const result = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 3,
			clearCount: 1,
			...defaultChartScoreFields,
			scores: [scoreInput({ isBest: true, score: 700000 })]
		});
		expect(result.userId).toBe('user-1');
		const fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched!.scores).toHaveLength(1);
	});

	it('keeps only the final score set across repeated replacements', async () => {
		const first = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 2,
			clearCount: 1,
			...defaultChartScoreFields,
			scores: [scoreInput({ isBest: true, score: 700000 }), scoreInput({ displayOrder: 1 })]
		});

		const second = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 5,
			clearCount: 3,
			fullCombo: true,
			maxCombo: 950,
			bestAchievementRate: null,
			bestRankLabel: 'A',
			lastPlayedAt: null,
			scores: [
				scoreInput({ isBest: true, score: 800000 }),
				scoreInput({ displayOrder: 1 }),
				scoreInput({ displayOrder: 2 }),
				scoreInput({ displayOrder: 3 })
			]
		});

		// Ensure writes land in distinct millisecond timestamps so created_at
		// preservation and updated_at progression can be reliably verified.
		await new Promise((resolve) => setTimeout(resolve, 15));

		const third = await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 9,
			clearCount: 7,
			fullCombo: false,
			maxCombo: 913,
			bestAchievementRate: 98.5,
			bestRankLabel: null,
			lastPlayedAt: '2026-10-04T18:30:00Z',
			scores: [
				scoreInput({
					displayOrder: 2,
					achievementRate: 83.25,
					rankLabel: 'A',
					cleared: false,
					perfect: 31,
					great: 22,
					good: 13,
					poor: 4,
					miss: 1,
					performedAt: '2026-10-02T14:00:00Z'
				}),
				scoreInput({
					displayOrder: 1,
					achievementRate: 94.5,
					rankLabel: 'S',
					cleared: true,
					perfect: 61,
					great: 42,
					good: 23,
					poor: 4,
					miss: 2,
					performedAt: '2026-10-03T16:00:00Z'
				}),
				scoreInput({
					isBest: true,
					score: 990000,
					perfect: 501,
					great: 402,
					good: 303,
					poor: 204,
					miss: 105
				})
			]
		});

		expect(second.id).toBe(first.id);
		expect(third.id).toBe(first.id);
		expect(third.createdAt).toBe(first.createdAt);
		expect(Date.parse(third.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
		expect(third).toMatchObject({
			chartId: 1,
			userId: 'user-1',
			playCount: 9,
			clearCount: 7,
			fullCombo: 0,
			maxCombo: 913,
			bestAchievementRate: 98.5,
			bestRankLabel: null,
			lastPlayedAt: '2026-10-04T18:30:00Z'
		});

		const finalBest = {
			isBest: 1,
			score: 990000,
			achievementRate: null,
			rankLabel: null,
			cleared: null,
			perfect: 501,
			great: 402,
			good: 303,
			poor: 204,
			miss: 105,
			performedAt: null,
			displayOrder: null
		};
		const finalRecent1 = {
			isBest: 0,
			score: null,
			achievementRate: 94.5,
			rankLabel: 'S',
			cleared: 1,
			perfect: 61,
			great: 42,
			good: 23,
			poor: 4,
			miss: 2,
			performedAt: '2026-10-03T16:00:00Z',
			displayOrder: 1
		};
		const finalRecent2 = {
			isBest: 0,
			score: null,
			achievementRate: 83.25,
			rankLabel: 'A',
			cleared: 0,
			perfect: 31,
			great: 22,
			good: 13,
			poor: 4,
			miss: 1,
			performedAt: '2026-10-02T14:00:00Z',
			displayOrder: 2
		};

		const fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched).not.toBeNull();
		const projected = fetched!.scores.map(({ id, chartScoreId, createdAt, ...rest }) => rest);
		expect(projected).toEqual([finalBest, finalRecent1, finalRecent2]);

		const scoreCount = await db
			.prepare('SELECT COUNT(*) AS cnt FROM scores')
			.first<{ cnt: number }>();
		expect(scoreCount!.cnt).toBe(3);
	});
});

describe('D1 CHECK constraints (real D1)', () => {
	it('rejects negative play_count', async () => {
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 1,
				userId: 'user-1',
				playCount: -1,
				clearCount: 0,
				...defaultChartScoreFields,
				scores: []
			})
		).rejects.toThrow();
	});

	it('rejects clear_count > play_count', async () => {
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 1,
				userId: 'user-1',
				playCount: 3,
				clearCount: 5,
				...defaultChartScoreFields,
				scores: []
			})
		).rejects.toThrow();
	});

	it('rejects negative score in a score row', async () => {
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 1,
				userId: 'user-1',
				playCount: 1,
				clearCount: 0,
				...defaultChartScoreFields,
				scores: [scoreInput({ isBest: true, score: -100 })]
			})
		).rejects.toThrow();
	});

	it('rejects achievement_rate > 100', async () => {
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 1,
				userId: 'user-1',
				playCount: 1,
				clearCount: 0,
				...defaultChartScoreFields,
				scores: [scoreInput({ isBest: false, score: 100, achievementRate: 150.0 })]
			})
		).rejects.toThrow();
	});

	it('rejects display_order > 5', async () => {
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: 1,
				userId: 'user-1',
				playCount: 1,
				clearCount: 0,
				...defaultChartScoreFields,
				scores: [scoreInput({ isBest: false, displayOrder: 6 })]
			})
		).rejects.toThrow();
	});

	it('rejects best rows with recent-score metadata', async () => {
		await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 1,
			clearCount: 0,
			...defaultChartScoreFields,
			scores: []
		});
		const chartScore = await getUserChartScoreForTest(db, 'user-1', 1);
		const chartScoreId = chartScore!.chartScore.id;

		for (const [column, value] of [
			['achievement_rate', 99.9],
			['rank_label', 'SS'],
			['cleared', 1],
			['performed_at', '2026-08-14T13:00:00Z'],
			['display_order', 1]
		] as const) {
			await expect(
				db
					.prepare(
						`INSERT INTO scores (chart_score_id, is_best, ${column}) VALUES (?, 1, ?)`
					)
					.bind(chartScoreId, value)
					.run()
			).rejects.toThrow();
		}
	});
});

describe('D1 partial unique indexes (real D1)', () => {
	it('rejects a second is_best=1 score for the same chart_score', async () => {
		// The upsert function uses a batch that deletes all old scores first,
		// so it cannot produce two is_best=1 rows. Instead, verify the index
		// directly: insert one best score via the function, then attempt a
		// raw second is_best=1 insert — it must be rejected.
		await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 1,
			clearCount: 1,
			...defaultChartScoreFields,
			scores: [scoreInput({ isBest: true, score: 900000 })]
		});

		const chartScore = await getUserChartScoreForTest(db, 'user-1', 1);
		const chartScoreId = chartScore!.chartScore.id;

		await expect(
			db
				.prepare('INSERT INTO scores (chart_score_id, is_best) VALUES (?, 1)')
				.bind(chartScoreId)
				.run()
		).rejects.toThrow(/UNIQUE constraint failed/);
	});

	it('rejects duplicate non-null display_order for the same chart_score', async () => {
		await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 5,
			clearCount: 2,
			...defaultChartScoreFields,
			scores: [
				scoreInput({ isBest: true, score: 900000 }),
				scoreInput({ isBest: false, displayOrder: 1, achievementRate: 80.0 })
			]
		});

		const chartScore = await getUserChartScoreForTest(db, 'user-1', 1);
		const chartScoreId = chartScore!.chartScore.id;

		// Attempt to insert a second score with display_order=1 for the same
		// chart_score — the partial unique index idx_scores_display_order must
		// reject it.
		await expect(
			db
				.prepare(
					'INSERT INTO scores (chart_score_id, is_best, display_order) VALUES (?, 0, 1)'
				)
				.bind(chartScoreId)
				.run()
		).rejects.toThrow(/UNIQUE constraint failed/);
	});

	it('allows multiple is_best=0 scores with NULL display_order (not constrained)', async () => {
		// The partial unique index only covers WHERE display_order IS NOT NULL,
		// and idx_scores_one_best only covers WHERE is_best = 1. So multiple
		// is_best=0 rows with NULL display_order are allowed.
		await upsertChartScoreAndReplaceScores(db, {
			chartId: 1,
			userId: 'user-1',
			playCount: 5,
			clearCount: 2,
			...defaultChartScoreFields,
			scores: [
				scoreInput({ isBest: true, score: 900000 }),
				scoreInput({ isBest: false, displayOrder: null }),
				scoreInput({ isBest: false, displayOrder: null })
			]
		});

		const fetched = await getUserChartScoreForTest(db, 'user-1', 1);
		expect(fetched!.scores).toHaveLength(3);
	});
});

// Read-path integration tests for the three SQL functions that the score page
// relies on. These are only mock-tested in score.test.ts; a wrong join/column
// or a broken visibility filter / recency ORDER BY would pass the mocks but
// fail in prod. This block seeds two users against real D1 and verifies
// pagination, the visibility filter (published OR owned), the
// ORDER BY MAX(cs.updatedAt) recency ordering, the batched chart-score fetch,
// and the visibility-batch map shape.
//
// Fixture (all ids are explicit so assertions can reference them):
//   simfiles: 1 (user-2, published), 2 (user-1, unpublished), 3 (user-2,
//             unpublished — NOT visible to user-1), 4 (user-2, published)
//   dtx_files (charts): 10→sim1, 11→sim2, 12→sim3, 13→sim4
//   chart_scores (user-1 has a row on every chart, including the invisible
//             sim3, so the visibility filter is actually exercised):
//     chart 10 (sim1): updated_at 2026-07-10  <- most recent VISIBLE
//     chart 11 (sim2): updated_at 2026-07-09
//     chart 12 (sim3): updated_at 2026-07-11  <- most recent overall, but
//                                                excluded by visibility
//     chart 13 (sim4): updated_at 2026-07-08
//   scores: best + 1 recent on chart_score 100 (chart 10); best only on 101.
const seedReadPathFixture = async (db: D1Database) => {
	// Clear the simfile/dtx_files/chart_scores/scores seeded by the outer
	// beforeEach so the explicit fixture below is the only data present.
	await db.prepare('DELETE FROM scores').run();
	await db.prepare('DELETE FROM chart_scores').run();
	await db.prepare('DELETE FROM simfile_objects').run();
	await db.prepare('DELETE FROM dtx_files').run();
	await db.prepare('DELETE FROM simfiles').run();

	await db
		.prepare(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, publish_date, created_at, updated_at)
			 VALUES
			   (1, 'Pub Other',    'A', 120, 'user-2', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
			   (2, 'Mine Unpub',   'B', 130, 'user-1', 0, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'),
			   (3, 'Other Unpub',  'C', 140, 'user-2', 0, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z'),
			   (4, 'Pub Other 2',  'D', 150, 'user-2', 1, '2026-01-04T00:00:00Z', '2026-01-04T00:00:00Z', '2026-01-04T00:00:00Z')`
		)
		.run();

	await db
		.prepare(
			`INSERT INTO dtx_files (id, label, level, simfile_id) VALUES
			   (10, 'BASIC', 5, 1),
			   (11, 'ADV',   8, 2),
			   (12, 'EXT',  10, 3),
			   (13, 'BASIC', 3, 4)`
		)
		.run();

	await db
		.prepare(
			`INSERT INTO chart_scores (id, chart_id, user_id, play_count, clear_count, created_at, updated_at)
			 VALUES
			   (100, 10, 'user-1', 7, 5, '2026-07-01T00:00:00Z', '2026-07-10T00:00:00Z'),
			   (101, 11, 'user-1', 3, 2, '2026-07-01T00:00:00Z', '2026-07-09T00:00:00Z'),
			   (102, 12, 'user-1', 9, 6, '2026-07-01T00:00:00Z', '2026-07-11T00:00:00Z'),
			   (103, 13, 'user-1', 2, 1, '2026-07-01T00:00:00Z', '2026-07-08T00:00:00Z')`
		)
		.run();

	await db
		.prepare(
			`INSERT INTO scores (id, chart_score_id, is_best, score, achievement_rate, rank_label, cleared, perfect, great, good, poor, miss, performed_at, display_order)
			 VALUES
			   (200, 100, 1, 950000, NULL, NULL, NULL, 500, 30, 10, 5, 2, NULL, NULL),
			   (201, 100, 0, NULL,   82.4, 'A', 1, NULL, NULL, NULL, NULL, NULL, '2026-06-01T00:00:00Z', 1),
			   (202, 101, 1, 880000, NULL, NULL, NULL, 400, 50, 20, 10, 5, NULL, NULL)`
		)
		.run();
};

describe('read-path SQL (real D1)', () => {
	beforeEach(async () => {
		await seedReadPathFixture(db);
	});

	describe('listUserScoredSimfiles', () => {
		it('returns only visible simfiles (published OR owned), ordered by recency', async () => {
			const { data, count } = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 1,
				pageSize: 20
			});

			// sim3 is owned by user-2 and unpublished -> excluded by the
			// visibility filter even though user-1 has a (most-recent)
			// chart_score on it. A broken filter would leak it.
			expect(count).toBe(3);
			expect(data.map((s) => s.id)).toEqual([1, 2, 4]);
			// Recency: MAX(cs.updatedAt) DESC -> sim1 (07-10), sim2 (07-09), sim4 (07-08).
			expect(data.map((s) => s.title)).toEqual(['Pub Other', 'Mine Unpub', 'Pub Other 2']);
		});

		it('paginates at the SQL level (page 1 and page 2)', async () => {
			const page1 = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 1,
				pageSize: 2
			});
			expect(page1.count).toBe(3);
			expect(page1.data.map((s) => s.id)).toEqual([1, 2]);

			const page2 = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 2,
				pageSize: 2
			});
			expect(page2.count).toBe(3);
			expect(page2.data.map((s) => s.id)).toEqual([4]);
		});

		it('uses simfile_id as a stable tie-breaker when updated_at ties', async () => {
			// Add sim5 (published, user-2) with a chart_score whose updated_at
			// TIES sim1's (2026-07-10). Without a secondary sort key, SQLite
			// could return sim1 and sim5 in either order — and swap them
			// between page requests, causing duplicates/omissions. The
			// d.simfile_id DESC tie-breaker makes the order deterministic.
			await db
				.prepare(
					`INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, publish_date, created_at, updated_at)
					 VALUES (5, 'Tied Pub', 'E', 160, 'user-2', 1, '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z', '2026-01-05T00:00:00Z')`
				)
				.run();
			await db
				.prepare(
					"INSERT INTO dtx_files (id, label, level, simfile_id) VALUES (14, 'ADV', 7, 5)"
				)
				.run();
			await db
				.prepare(
					`INSERT INTO chart_scores (id, chart_id, user_id, play_count, clear_count, created_at, updated_at)
					 VALUES (104, 14, 'user-1', 1, 1, '2026-07-01T00:00:00Z', '2026-07-10T00:00:00Z')`
				)
				.run();

			// Tied updated_at (07-10) -> sim5 (id 5) before sim1 (id 1) under
			// d.simfile_id DESC. Full visible order: 5, 1, 2, 4.
			const { data } = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 1,
				pageSize: 20
			});
			expect(data.map((s) => s.id)).toEqual([5, 1, 2, 4]);

			// Page boundary right at the tie: page 1 size 1 -> [5], page 2 -> [1].
			// A non-deterministic tie would risk returning [1] then [1] (dup) or
			// skipping sim5. The tie-breaker keeps both pages stable.
			const p1 = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 1,
				pageSize: 1
			});
			const p2 = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 2,
				pageSize: 1
			});
			expect(p1.data.map((s) => s.id)).toEqual([5]);
			expect(p2.data.map((s) => s.id)).toEqual([1]);
		});

		it('joins dtx_files for each returned simfile', async () => {
			const { data } = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 1,
				pageSize: 20
			});
			const sim1 = data.find((s) => s.id === 1);
			expect(sim1?.dtxFiles).toEqual([{ id: 10, level: 5, label: 'BASIC', r2Key: null }]);
		});

		it('returns empty data with count 0 for a user with no scores', async () => {
			const { data, count } = await listUserScoredSimfiles(db, {
				userId: 'nobody',
				page: 1,
				pageSize: 20
			});
			expect(count).toBe(0);
			expect(data).toEqual([]);
		});

		it('clamps page 0 to the first page and returns count for a page past the data', async () => {
			const clamped = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 0,
				pageSize: 2
			});
			expect(clamped.count).toBe(3);
			expect(clamped.data.map((s) => s.id)).toEqual([1, 2]);

			const beyond = await listUserScoredSimfiles(db, {
				userId: 'user-1',
				page: 999,
				pageSize: 2
			});
			expect(beyond).toEqual({ data: [], count: 3 });
		});
	});

	describe('listUserChartScores', () => {
		it('batch-fetches chart_scores + scores keyed by chart_id, best-first', async () => {
			const map = await listUserChartScores(db, 'user-1', [10, 11]);

			expect(map.size).toBe(2);
			const chart10 = map.get(10)!;
			expect(chart10.chartScore.id).toBe(100);
			expect(chart10.chartScore.playCount).toBe(7);
			// best-first (is_best DESC), then display_order ASC.
			expect(chart10.scores).toHaveLength(2);
			expect(chart10.scores[0].isBest).toBe(1);
			expect(chart10.scores[0].score).toBe(950000);
			expect(chart10.scores[1].isBest).toBe(0);
			expect(chart10.scores[1].displayOrder).toBe(1);

			const chart11 = map.get(11)!;
			expect(chart11.chartScore.id).toBe(101);
			expect(chart11.scores).toHaveLength(1);
			expect(chart11.scores[0].isBest).toBe(1);
		});

		it('returns an empty map for an empty chart-id list', async () => {
			const map = await listUserChartScores(db, 'user-1', []);
			expect(map.size).toBe(0);
		});

		it('omits charts the user has no chart_score for', async () => {
			// Chart 13 exists (sim4) but user-1's score on it (chart_score 103)
			// has no scores rows — the chart_score itself is still returned.
			// Chart 999 has no chart_score at all -> absent from the map.
			const map = await listUserChartScores(db, 'user-1', [13, 999]);
			expect(map.size).toBe(1);
			expect(map.has(13)).toBe(true);
			expect(map.get(13)!.scores).toEqual([]);
			expect(map.has(999)).toBe(false);
		});
	});

	describe('getChartVisibilityBatch', () => {
		it('resolves owner + published flag for each chart id', async () => {
			const map = await getChartVisibilityBatch(db, [10, 11, 12, 13]);
			expect(map.size).toBe(4);
			expect(map.get(10)).toEqual({ userId: 'user-2', isPublished: 1 });
			expect(map.get(11)).toEqual({ userId: 'user-1', isPublished: 0 });
			expect(map.get(12)).toEqual({ userId: 'user-2', isPublished: 0 });
			expect(map.get(13)).toEqual({ userId: 'user-2', isPublished: 1 });
		});

		it('omits unknown chart ids from the map', async () => {
			const map = await getChartVisibilityBatch(db, [10, 999]);
			expect(map.size).toBe(1);
			expect(map.has(10)).toBe(true);
			expect(map.has(999)).toBe(false);
		});

		it('returns an empty map for an empty id list', async () => {
			const map = await getChartVisibilityBatch(db, []);
			expect(map.size).toBe(0);
		});
	});
});

// ---------------------------------------------------------------------------
// Simfile/user/profile CRUD and paged reads. These cases were previously only
// covered by the mock-based queries.test.ts; the real-D1 cases below keep the
// meaningful behavior (atomic display-id allocation, escaped LIKE, published
// projection, ordered deletes, chunking) without porting builder/bind asserts.
// ---------------------------------------------------------------------------

const clearCatalog = async () => {
	await db.batch(
		[
			'DELETE FROM scores',
			'DELETE FROM chart_scores',
			'DELETE FROM simfile_objects',
			'DELETE FROM dtx_files',
			'DELETE FROM simfiles',
			'DELETE FROM user_profiles'
		].map((statement) => db.prepare(statement))
	);
};

describe('simfile reads and writes (real D1)', () => {
	beforeEach(async () => {
		await clearCatalog();
	});

	it('getSimfile returns a joined row with ascending chart ids and null when missing', async () => {
		const simfile = await createSimfile(db, {
			title: 'Joined',
			artist: 'Artist',
			bpm: 120,
			userId: 'user-1',
			isPublished: true
		});
		await createDtxFiles(db, [
			{ label: 'BSC', level: 5, simfileId: simfile.id },
			{ label: 'ADV', level: 8, simfileId: simfile.id }
		]);

		const row = await getSimfile(db, simfile.id);
		expect(row).toMatchObject({
			id: simfile.id,
			title: 'Joined',
			userId: 'user-1',
			isPublished: 1,
			dtxFiles: [
				{ label: 'BSC', level: 5 },
				{ label: 'ADV', level: 8 }
			]
		});
		expect(await getSimfile(db, 9999)).toBeNull();
	});

	it('getSimfileOwner returns the owner flags and null when missing', async () => {
		const simfile = await createSimfile(db, {
			bpm: 120,
			userId: 'user-7',
			isPublished: false
		});
		expect(await getSimfileOwner(db, simfile.id)).toEqual({
			userId: 'user-7',
			isPublished: 0
		});
		expect(await getSimfileOwner(db, 9999)).toBeNull();
	});

	it('listSimfiles filters MINE rows and orders published rows by publish date', async () => {
		const older = await createSimfile(db, {
			title: 'Older',
			bpm: 120,
			userId: 'user-2',
			isPublished: true,
			publishDate: '2026-01-01T00:00:00Z'
		});
		await createSimfile(db, {
			title: 'Mine',
			bpm: 120,
			userId: 'user-1',
			isPublished: false
		});
		await createSimfile(db, {
			title: 'Newer',
			bpm: 120,
			userId: 'user-2',
			isPublished: true,
			publishDate: '2026-02-01T00:00:00Z'
		});
		await updateSimfileDriveFile(db, older.id, 'user-2', {
			googleDriveFileId: 'drive-older',
			downloadUrl: 'https://drive.google.com/uc?id=drive-older'
		});
		await createDtxFiles(db, [
			{ label: 'BSC', level: 5, simfileId: older.id },
			{ label: 'ADV', level: 8, simfileId: older.id }
		]);

		const mine = await listSimfiles(db, { userId: 'user-1' });
		expect(mine.count).toBe(1);
		expect(mine.data.map((row) => row.title)).toEqual(['Mine']);

		const published = await listSimfiles(db, { publishedOnly: true });
		expect(published.count).toBe(2);
		expect(published.data.map((row) => row.title)).toEqual(['Newer', 'Older']);
		// Published projection omits owner-only columns.
		expect(published.data[1]).not.toHaveProperty('userId');
		expect(published.data[1]).not.toHaveProperty('googleDriveFileId');
		// Batched chart rows keep ascending id order.
		expect(published.data[1].dtxFiles.map((file) => file.label)).toEqual(['BSC', 'ADV']);

		const secondPage = await listSimfiles(db, { publishedOnly: true, page: 2, pageSize: 1 });
		expect(secondPage.data.map((row) => row.title)).toEqual(['Older']);
	});

	it('listSimfiles treats LIKE metacharacters literally and keeps counts/paging', async () => {
		await createSimfile(db, {
			title: '100% Match',
			bpm: 120,
			userId: 'u',
			isPublished: true,
			publishDate: '2026-01-01T00:00:00Z'
		});
		await createSimfile(db, {
			title: '100x Match',
			bpm: 120,
			userId: 'u',
			isPublished: true,
			publishDate: '2026-01-02T00:00:00Z'
		});
		await createSimfile(db, {
			title: 'under_score',
			bpm: 120,
			userId: 'u',
			isPublished: true,
			publishDate: '2026-01-03T00:00:00Z'
		});

		const percent = await listSimfiles(db, { publishedOnly: true, search: '%' });
		expect(percent.count).toBe(1);
		expect(percent.data.map((row) => row.title)).toEqual(['100% Match']);

		const underscore = await listSimfiles(db, { publishedOnly: true, search: '_' });
		expect(underscore.data.map((row) => row.title)).toEqual(['under_score']);

		// page 0 clamps to page 1 instead of producing a negative offset.
		const clamped = await listSimfiles(db, { publishedOnly: true, page: 0, pageSize: 2 });
		expect(clamped.data.map((row) => row.title)).toEqual(['under_score', '100x Match']);
		expect(clamped.count).toBe(3);
	});

	it('searchSimfiles applies visibility, literal escaping and excluded-id over-fetch', async () => {
		expect(await searchSimfiles(db, { query: '   ', userId: 'user-1' })).toEqual([]);

		const ids: number[] = [];
		for (let i = 0; i < 25; i++) {
			const row = await createSimfile(db, {
				title: `Needle ${i}`,
				artist: 'A',
				bpm: 120,
				userId: 'user-2',
				isPublished: true,
				publishDate: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`
			});
			ids.push(row.id);
		}
		await createSimfile(db, {
			title: 'Needle Private',
			bpm: 120,
			userId: 'user-2',
			isPublished: false
		});
		await createSimfile(db, {
			title: 'Needle Mine',
			bpm: 120,
			userId: 'user-1',
			isPublished: false
		});
		await createSimfile(db, {
			title: 'Literal 100%',
			bpm: 120,
			userId: 'user-2',
			isPublished: true
		});
		await createSimfile(db, {
			title: 'Literal 100x',
			bpm: 120,
			userId: 'user-2',
			isPublished: true
		});

		const visible = await searchSimfiles(db, { query: 'Needle', userId: 'user-1', limit: 50 });
		expect(visible.map((row) => row.title)).toContain('Needle Mine');
		expect(visible.map((row) => row.title)).not.toContain('Needle Private');
		expect(await searchSimfiles(db, { query: 'Needle', userId: 'user-1' })).toHaveLength(8);

		const escaped = await searchSimfiles(db, { query: '100%', userId: 'user-1' });
		expect(escaped.map((row) => row.title)).toEqual(['Literal 100%']);

		// Over-fetch by excluded ids so valid rows past the excluded prefix survive.
		const page = await searchSimfiles(db, {
			query: 'Needle',
			userId: 'user-1',
			limit: 5,
			excludeIds: ids.slice(0, 10)
		});
		expect(page.map((row) => row.id)).toEqual(ids.slice(10, 15));
	});

	it('allocates per-user display ids atomically and honours explicit ids', async () => {
		expect(await getNextDisplayId(db, 'user-1')).toBe(1);

		const first = await createSimfile(db, { bpm: 120, userId: 'user-1' });
		const second = await createSimfile(db, { bpm: 120, userId: 'user-1' });
		const otherUser = await createSimfile(db, { bpm: 120, userId: 'user-2' });
		const explicit = await createSimfile(db, { bpm: 120, userId: 'user-1', displayId: 12 });
		const zeroAllocates = await createSimfile(db, {
			bpm: 120,
			userId: 'user-1',
			displayId: 0
		});

		expect([first.displayId, second.displayId, otherUser.displayId]).toEqual([1, 2, 1]);
		expect(explicit.displayId).toBe(12);
		expect(zeroAllocates.displayId).toBe(13);
		expect(await getNextDisplayId(db, 'user-1')).toBe(14);
		expect(first).toMatchObject({ title: '', artist: '', isPublished: 0, downloadUrl: null });
		expect(first.createdAt).toBe(first.publishDate);
	});

	it('updateSimfile rejects empty payloads and missing rows', async () => {
		const simfile = await createSimfile(db, { bpm: 120, userId: 'user-1' });
		await expect(updateSimfile(db, simfile.id, {})).rejects.toThrow('No fields to update');
		await expect(updateSimfile(db, 9999, { title: 'x' })).rejects.toThrow('Simfile not found');

		const updated = await updateSimfile(db, simfile.id, {
			title: 'Renamed',
			isPublished: true,
			previewUrl: 'https://example/preview.mp3'
		});
		expect(updated).toMatchObject({
			title: 'Renamed',
			isPublished: 1,
			previewUrl: 'https://example/preview.mp3'
		});
	});

	it('createDtxFiles returns inserted rows in order and handles an empty list', async () => {
		const simfile = await createSimfile(db, { bpm: 120, userId: 'user-1' });
		expect(await createDtxFiles(db, [])).toEqual([]);
		const rows = await createDtxFiles(db, [
			{ label: 'BSC', level: 5, simfileId: simfile.id },
			{ label: 'ADV', level: 8, simfileId: simfile.id }
		]);
		expect(rows.map((row) => ({ label: row.label, level: row.level }))).toEqual([
			{ label: 'BSC', level: 5 },
			{ label: 'ADV', level: 8 }
		]);
	});

	it('deleteSimfile removes scores, chart scores, charts and the simfile in order', async () => {
		const simfile = await createSimfile(db, { bpm: 120, userId: 'user-1', isPublished: true });
		const [chart] = await createDtxFiles(db, [
			{ label: 'BSC', level: 5, simfileId: simfile.id }
		]);
		await upsertChartScoreAndReplaceScores(db, {
			chartId: chart.id,
			userId: 'user-1',
			playCount: 1,
			clearCount: 1,
			...defaultChartScoreFields,
			scores: [scoreInput({ isBest: true, score: 1 })]
		});

		await deleteSimfile(db, simfile.id);

		for (const table of ['scores', 'chart_scores', 'dtx_files', 'simfiles']) {
			const row = await db
				.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`)
				.first<{ cnt: number }>();
			expect({ table, cnt: row!.cnt }).toEqual({ table, cnt: 0 });
		}
		await expect(deleteSimfile(db, 9999)).rejects.toThrow('Simfile not found');
	});

	it('user profiles insert, read and update through upsert', async () => {
		expect(await getUserProfile(db, 'user-1')).toBeNull();
		const inserted = await upsertUserProfile(db, { userId: 'user-1', username: 'alice' });
		expect(inserted).toMatchObject({ userId: 'user-1', username: 'alice' });

		const updated = await upsertUserProfile(db, { userId: 'user-1', username: 'alice2' });
		expect(updated.id).toBe(inserted.id);
		expect(updated.username).toBe('alice2');
		expect(await getUserProfile(db, 'user-1')).toEqual(updated);
	});

	it('keeps chart scores isolated per user on the same chart', async () => {
		const simfile = await createSimfile(db, {
			bpm: 120,
			userId: 'user-1',
			isPublished: true
		});
		const [chart] = await createDtxFiles(db, [
			{ label: 'BSC', level: 5, simfileId: simfile.id }
		]);

		for (const [userId, playCount] of [
			['user-1', 3],
			['user-2', 9]
		] as const) {
			await upsertChartScoreAndReplaceScores(db, {
				chartId: chart.id,
				userId,
				playCount,
				clearCount: 0,
				...defaultChartScoreFields,
				scores: [scoreInput({ isBest: true, score: playCount * 100 })]
			});
		}

		expect((await getUserChartScoreForTest(db, 'user-1', chart.id))!.chartScore.playCount).toBe(
			3
		);
		expect((await getUserChartScoreForTest(db, 'user-2', chart.id))!.chartScore.playCount).toBe(
			9
		);
	});

	it('chunks chart ids and child scores across both 99-row boundaries', async () => {
		const simfile = await createSimfile(db, { bpm: 120, userId: 'user-1' });
		const chartIds = Array.from({ length: 110 }, (_, i) => i + 1);

		// Seed charts and aggregate rows on both sides of the 99-id boundaries.
		// Twenty rows per statement keeps the bind count under the D1 limit.
		for (let i = 0; i < chartIds.length; i += 20) {
			const chunk = chartIds.slice(i, i + 20);
			await db
				.prepare(
					`INSERT INTO dtx_files (id, label, level, simfile_id) VALUES ${chunk
						.map(() => '(?, ?, ?, ?)')
						.join(', ')}`
				)
				.bind(...chunk.flatMap((id) => [id, 'BSC', 5, simfile.id]))
				.run();
			await db
				.prepare(
					`INSERT INTO chart_scores (chart_id, user_id, play_count, clear_count) VALUES ${chunk
						.map(() => '(?, ?, ?, ?)')
						.join(', ')}`
				)
				.bind(...chunk.flatMap((id) => [id, 'user-1', 1, 0]))
				.run();
		}

		// Chart 99 is the last id of the first chart-id/aggregate chunk and
		// chart 100 the first of the second, so a dropped later chunk loses a
		// matching row (and its child score).
		const boundary = async (chartId: number, score: number) => {
			const chartScore = await db
				.prepare('SELECT id FROM chart_scores WHERE chart_id = ?')
				.bind(chartId)
				.first<{ id: number }>();
			await db
				.prepare('INSERT INTO scores (chart_score_id, is_best, score) VALUES (?, 1, ?)')
				.bind(chartScore!.id, score)
				.run();
		};
		await boundary(99, 990);
		await boundary(100, 1000);

		const scoresByChart = await listUserChartScores(db, 'user-1', chartIds);
		expect(scoresByChart.size).toBe(110);
		expect(scoresByChart.get(99)!.scores.map((score) => score.score)).toEqual([990]);
		expect(scoresByChart.get(100)!.scores.map((score) => score.score)).toEqual([1000]);
		expect(scoresByChart.get(1)!.scores).toEqual([]);
		expect(scoresByChart.get(110)!.chartScore.chartId).toBe(110);

		const deduped = await listUserChartScores(db, 'user-1', [99, 99, 100, 100]);
		expect(deduped.size).toBe(2);

		// Visibility chunking: 110 existing ids + 40 missing ids spans a second
		// chunk that starts at chart 101 (boundary 100).
		const visibility = await getChartVisibilityBatch(db, [
			...chartIds,
			...Array.from({ length: 40 }, (_, i) => 1000 + i)
		]);
		expect(visibility.size).toBe(110);
		expect(visibility.get(99)).toEqual({ userId: 'user-1', isPublished: 0 });
		expect(visibility.get(100)).toEqual({ userId: 'user-1', isPublished: 0 });
		expect(visibility.get(101)).toEqual({ userId: 'user-1', isPublished: 0 });
	});

	it('rolls back the aggregate and scores when a later child insert violates a CHECK', async () => {
		const simfile = await createSimfile(db, { bpm: 120, userId: 'user-1' });
		const [chart] = await createDtxFiles(db, [
			{ label: 'BSC', level: 5, simfileId: simfile.id }
		]);

		await upsertChartScoreAndReplaceScores(db, {
			chartId: chart.id,
			userId: 'user-1',
			playCount: 5,
			clearCount: 2,
			...defaultChartScoreFields,
			scores: [
				scoreInput({ isBest: true, score: 900000 }),
				scoreInput({ isBest: false, displayOrder: 1, achievementRate: 80 })
			]
		});

		// First child insert is valid; the second violates the
		// achievement_rate <= 100 CHECK after it. D1 batch atomicity must roll
		// back the aggregate upsert and the valid child too.
		await expect(
			upsertChartScoreAndReplaceScores(db, {
				chartId: chart.id,
				userId: 'user-1',
				playCount: 99,
				clearCount: 99,
				...defaultChartScoreFields,
				scores: [
					scoreInput({ isBest: true, score: 999999 }),
					scoreInput({ isBest: false, displayOrder: 1, achievementRate: 150 })
				]
			})
		).rejects.toThrow();

		const stored = await getUserChartScoreForTest(db, 'user-1', chart.id);
		expect(stored!.chartScore.playCount).toBe(5);
		expect(stored!.chartScore.clearCount).toBe(2);
		expect(stored!.scores.map((score) => score.score)).toEqual([900000, null]);
	});
});

// ---------------------------------------------------------------------------
// Exact R2 object inventory (simfile_objects) and declared chart keys.
// ---------------------------------------------------------------------------

const seedInventorySong = async (title = 'Inventory Song'): Promise<number> =>
	(await createSimfile(db, { title, artist: 'Artist', bpm: 120, userId: 'user-1' })).id;

const seedInventoryChart = async (
	simfileId: number,
	r2Key: string | null,
	label = 'BASIC'
): Promise<number> => (await createDtxFiles(db, [{ label, level: 5, simfileId, r2Key }]))[0].id;

describe('simfile object inventory (real D1)', () => {
	beforeEach(async () => {
		await clearCatalog();
	});

	it('records metadata and keeps the newest timestamp on overwrite', async () => {
		const songId = await seedInventorySong();

		const inserted = await upsertSimfileObject(db, {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 10,
			uploaded: '2026-01-01T00:00:00.000Z'
		});
		expect(inserted).toMatchObject({
			status: 'written',
			object: { key: `${songId}/chart.dtx`, size: 10, uploaded: '2026-01-01T00:00:00.000Z' }
		});

		const stale = await upsertSimfileObject(db, {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 5,
			uploaded: '2025-12-31T00:00:00.000Z'
		});
		expect(stale).toEqual({ status: 'stale' });
		expect((await listSimfileObjects(db, [songId])).get(songId)).toMatchObject([{ size: 10 }]);

		// Equal timestamps are an accepted tie: the later write takes the row.
		const equal = await upsertSimfileObject(db, {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 20,
			uploaded: '2026-01-01T00:00:00.000Z'
		});
		expect(equal.status).toBe('written');

		const newer = await upsertSimfileObject(db, {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 30,
			uploaded: '2026-02-01T00:00:00.000Z'
		});
		expect(newer).toMatchObject({ status: 'written', object: { size: 30 } });
		const rows = (await listSimfileObjects(db, [songId])).get(songId)!;
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ size: 30, uploaded: '2026-02-01T00:00:00.000Z' });
	});

	it('distinguishes a stale live-parent write from a deleted parent', async () => {
		const songId = await seedInventorySong();
		await upsertSimfileObject(db, {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 10,
			uploaded: '2026-01-01T00:00:00.000Z'
		});

		await deleteSimfile(db, songId);
		const missing = await upsertSimfileObject(db, {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 99,
			uploaded: '2027-01-01T00:00:00.000Z'
		});
		expect(missing).toEqual({ status: 'missing-parent' });
		const objects = await db
			.prepare('SELECT COUNT(*) AS cnt FROM simfile_objects WHERE simfile_id = ?')
			.bind(songId)
			.first<{ cnt: number }>();
		expect(objects!.cnt).toBe(0);
	});

	it('enforces the simfile foreign key and the primary key', async () => {
		await expect(
			db
				.prepare(
					'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
				)
				.bind('999/orphan.dtx', 999, 1, '2026-01-01T00:00:00.000Z')
				.run()
		).rejects.toThrow();

		const songId = await seedInventorySong();
		await expect(
			db
				.prepare(
					'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
				)
				.bind(null, songId, 1, '2026-01-01T00:00:00.000Z')
				.run()
		).rejects.toThrow();

		const row = {
			key: `${songId}/chart.dtx`,
			simfileId: songId,
			size: 1,
			uploaded: '2026-01-01T00:00:00.000Z'
		};
		await upsertSimfileObject(db, row);
		await expect(
			db
				.prepare(
					'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
				)
				.bind(row.key, songId, 2, row.uploaded)
				.run()
		).rejects.toThrow();
	});

	it('lists only requested songs in insertion order, including non-BINARY key order', async () => {
		const song1 = await seedInventorySong('Song 1');
		const song2 = await seedInventorySong('Song 2');
		for (const [songId, key] of [
			[song1, `${song1}/set.def`],
			[song1, `${song1}/a.dtx`],
			[song1, `${song1}/B.dtx`],
			[song2, `${song2}/a.dtx`]
		] as const) {
			await upsertSimfileObject(db, {
				key,
				simfileId: songId,
				size: key.length,
				uploaded: '2026-01-01T00:00:00.000Z'
			});
		}

		const listed = await listSimfileObjects(db, [song2, song1, 999]);
		expect(listed.get(song1)!.map((row) => row.key)).toEqual([
			`${song1}/set.def`,
			`${song1}/a.dtx`,
			`${song1}/B.dtx`
		]);
		expect(listed.get(song2)!.map((row) => row.key)).toEqual([`${song2}/a.dtx`]);
		expect(listed.get(999)).toEqual([]);
	});

	it('returns false for empty input, unknown IDs, and inventory-free songs', async () => {
		const songId = await seedInventorySong();

		expect(await listSimfileContentExistence(db, [])).toEqual(new Map());
		expect(await listSimfileContentExistence(db, [songId, 999])).toEqual(
			new Map([
				[songId, false],
				[999, false]
			])
		);
	});

	it('excludes preview basenames case-insensitively without excluding suffix names', async () => {
		const previewSong = await seedInventorySong('Preview only');
		const suffixSong = await seedInventorySong('Suffix files');
		for (const [simfileId, key] of [
			[previewSong, `${previewSong}/PREVIEW.JPG`],
			[previewSong, `${previewSong}/sub/PREVIEW.MP3`],
			[suffixSong, `${suffixSong}/xpreview.jpg`],
			[suffixSong, `${suffixSong}/mypreview.mp3`]
		] as const) {
			await upsertSimfileObject(db, {
				key,
				simfileId,
				size: 1,
				uploaded: '2026-01-01T00:00:00.000Z'
			});
		}

		expect(await listSimfileContentExistence(db, [previewSong, suffixSong])).toEqual(
			new Map([
				[previewSong, false],
				[suffixSong, true]
			])
		);
	});

	it('chunks content-existence reads over 100 simfile IDs', async () => {
		const songs = Array.from({ length: 101 }, (_, index) => index + 1);
		await db.exec(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id) VALUES ${songs
				.map((id) => `(${id}, 'Song ${id}', 'A', 120, 'user-1')`)
				.join(',')}`
		);
		await db.exec(
			`INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES ${songs
				.slice(0, 100)
				.map((id) => `('${id}/chart.dtx', ${id}, ${id}, '2026-01-01T00:00:00.000Z')`)
				.join(',')}, ('101/preview.jpg', 101, 101, '2026-01-01T00:00:00.000Z')`
		);

		const existence = await listSimfileContentExistence(db, [...songs].reverse());
		expect(existence.size).toBe(101);
		expect(existence.get(1)).toBe(true);
		expect(existence.get(100)).toBe(true);
		expect(existence.get(101)).toBe(false);
	});

	it('chunks inventory reads over 100 simfile IDs', async () => {
		const songs = Array.from({ length: 101 }, (_, index) => index + 1);
		await db.exec(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id) VALUES ${songs
				.map((id) => `(${id}, 'Song ${id}', 'A', 120, 'user-1')`)
				.join(',')}`
		);
		await db.exec(
			`INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES ${songs
				.map((id) => `('${id}/chart.dtx', ${id}, ${id}, '2026-01-01T00:00:00.000Z')`)
				.join(',')}`
		);

		const listed = await listSimfileObjects(db, [...songs].reverse());
		expect(listed.size).toBe(101);
		expect(listed.get(1)!.map((row) => row.key)).toEqual(['1/chart.dtx']);
		expect(listed.get(101)!.map((row) => row.key)).toEqual(['101/chart.dtx']);
	});

	it('chunks chart-join reads over 100 simfile IDs and keeps chart ID order', async () => {
		const songs = Array.from({ length: 101 }, (_, index) => index + 1);
		await db.exec(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id) VALUES ${songs
				.map((id) => `(${id}, 'Song ${id}', 'A', 120, 'user-1')`)
				.join(',')}`
		);
		await db.exec(
			`INSERT INTO dtx_files (id, simfile_id, label, level, r2_key) VALUES ${songs
				.map((id) => `(${id * 10}, ${id}, 'BASIC', 5, '${id}/chart.dtx')`)
				.join(',')}`
		);
		await db.exec(
			`INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES ${songs
				.map((id) => `('${id}/chart.dtx', ${id}, ${id}, '2026-01-01T00:00:00.000Z')`)
				.join(',')}`
		);

		const rows = await listChartsWithObjects(db, [...songs].reverse());
		expect(rows).toHaveLength(101);
		expect(rows[0]).toMatchObject({ chartId: 10, simfileId: 1, size: 1 });
		expect(rows[100]).toMatchObject({ chartId: 1010, simfileId: 101, size: 101 });
	});

	it('selects previews top-level first, then BINARY key, ignoring non-preview files', async () => {
		const songId = await seedInventorySong();
		for (const key of [
			`${songId}/zzz/preview.mp3`,
			`${songId}/xpreview.mp3`,
			`${songId}/preview.jpg`,
			`${songId}/audio/preview.mp3`
		]) {
			await upsertSimfileObject(db, {
				key,
				simfileId: songId,
				size: 1,
				uploaded: '2026-01-01T00:00:00.000Z'
			});
		}

		// Task 3 composes the inventory write and preview selection in one batch.
		const orm = createDrizzleDb(db);
		const [previewRows] = await orm.batch([
			buildSimfileObjectUpsert(orm, {
				key: `${songId}/PREVIEW.MP3`,
				simfileId: songId,
				size: 1,
				uploaded: '2026-01-01T00:00:00.000Z'
			}),
			buildPreviewKeyUpdate(orm, songId)
		]);
		expect(previewRows).toHaveLength(1);
		let stored = await db
			.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
			.bind(songId)
			.first<{ r2_preview_key: string | null }>();
		expect(stored!.r2_preview_key).toBe(`${songId}/PREVIEW.MP3`);

		await db
			.prepare('DELETE FROM simfile_objects WHERE key = ?')
			.bind(`${songId}/PREVIEW.MP3`)
			.run();
		await orm.batch([buildPreviewKeyUpdate(orm, songId)]);
		stored = await db
			.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
			.bind(songId)
			.first<{ r2_preview_key: string | null }>();
		expect(stored!.r2_preview_key).toBe(`${songId}/audio/preview.mp3`);

		await db.prepare('DELETE FROM simfile_objects').run();
		await orm.batch([buildPreviewKeyUpdate(orm, songId)]);
		stored = await db
			.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
			.bind(songId)
			.first<{ r2_preview_key: string | null }>();
		expect(stored!.r2_preview_key).toBeNull();
	});

	it('replaces one song atomically without touching another song', async () => {
		const song1 = await seedInventorySong('Replace 1');
		const song2 = await seedInventorySong('Replace 2');
		await upsertSimfileObject(db, {
			key: `${song1}/old.dtx`,
			simfileId: song1,
			size: 1,
			uploaded: '2026-01-01T00:00:00.000Z'
		});
		await upsertSimfileObject(db, {
			key: `${song2}/keep.dtx`,
			simfileId: song2,
			size: 2,
			uploaded: '2026-01-01T00:00:00.000Z'
		});

		await replaceSimfileObjects(db, song1, [
			{ key: `${song1}/new.dtx`, size: 3, uploaded: '2026-02-01T00:00:00.000Z' },
			{ key: `${song1}/preview.mp3`, size: 4, uploaded: '2026-02-01T00:00:00.000Z' }
		]);
		expect(
			(await listSimfileObjects(db, [song1, song2])).get(song1)!.map((row) => row.key)
		).toEqual([`${song1}/new.dtx`, `${song1}/preview.mp3`]);
		expect((await listSimfileObjects(db, [song2])).get(song2)!.map((row) => row.key)).toEqual([
			`${song2}/keep.dtx`
		]);
		const preview = await db
			.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
			.bind(song1)
			.first<{ r2_preview_key: string | null }>();
		expect(preview!.r2_preview_key).toBe(`${song1}/preview.mp3`);

		await replaceSimfileObjects(db, song1, []);
		expect((await listSimfileObjects(db, [song1])).get(song1)).toEqual([]);
		const cleared = await db
			.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
			.bind(song1)
			.first<{ r2_preview_key: string | null }>();
		expect(cleared!.r2_preview_key).toBeNull();
	});

	it('preserves non-BINARY input order through batched inventory replacement', async () => {
		const songId = await seedInventorySong('Ordered replacement');

		await replaceSimfileObjects(db, songId, [
			{ key: `${songId}/ext.dtx.png`, size: 1, uploaded: '2026-02-01T00:00:00.000Z' },
			{ key: `${songId}/ext.dtx`, size: 2, uploaded: '2026-02-01T00:00:00.000Z' }
		]);

		expect((await listSimfileObjects(db, [songId])).get(songId)!.map((row) => row.key)).toEqual(
			[`${songId}/ext.dtx.png`, `${songId}/ext.dtx`]
		);
	});

	it('applies chart key assignments and chunked inventory inserts in the same song batch', async () => {
		const songId = await seedInventorySong('Backfill song');
		const chart1 = await seedInventoryChart(songId, null, 'BASIC');
		const chart2 = await seedInventoryChart(songId, `${songId}/keep.dtx`, 'ADVANCED');

		const objects = Array.from({ length: 30 }, (_, index) => ({
			key: `${songId}/chart-${String(index).padStart(2, '0')}.dtx`,
			size: index + 1,
			uploaded: '2026-02-01T00:00:00.000Z'
		}));
		objects.push({
			key: `${songId}/preview.mp3`,
			size: 99,
			uploaded: '2026-02-01T00:00:00.000Z'
		});

		await replaceSimfileObjects(db, songId, objects, [
			{ chartId: chart1, r2Key: `${songId}/chart-00.dtx` },
			{ chartId: chart2, r2Key: `${songId}/keep.dtx` }
		]);

		const inventory = (await listSimfileObjects(db, [songId])).get(songId)!;
		expect(inventory).toHaveLength(31);
		expect(inventory[0].key).toBe(`${songId}/chart-00.dtx`);
		expect(inventory[30].key).toBe(`${songId}/preview.mp3`);
		expect((await listChartsWithObjects(db, [songId])).map((row) => row.r2Key)).toEqual([
			`${songId}/chart-00.dtx`,
			`${songId}/keep.dtx`
		]);
		const stored = await db
			.prepare('SELECT r2_preview_key FROM simfiles WHERE id = ?')
			.bind(songId)
			.first<{ r2_preview_key: string | null }>();
		expect(stored!.r2_preview_key).toBe(`${songId}/preview.mp3`);
	});

	it('LEFT JOINs declared chart keys to exact same-song inventory only', async () => {
		const song1 = await seedInventorySong('Join 1');
		const song2 = await seedInventorySong('Join 2');
		const chart1 = await seedInventoryChart(song1, `${song1}/chart.dtx`, 'BASIC');
		const chart2 = await seedInventoryChart(song1, `${song1}/missing.dtx`, 'ADV');
		const otherSongChart = await seedInventoryChart(song2, `${song2}/chart.dtx`, 'EXT');

		// Correct same-song inventory row for song2's chart.
		await upsertSimfileObject(db, {
			key: `${song2}/chart.dtx`,
			simfileId: song2,
			size: 222,
			uploaded: '2026-01-01T00:00:00.000Z'
		});
		// A corrupt row with song2's ownership but song1's declared key must not
		// satisfy song1's chart: the join requires the same simfile ID.
		await db
			.prepare(
				'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
			)
			.bind(`${song1}/chart.dtx`, song2, 111, '2026-01-01T00:00:00.000Z')
			.run();

		const rows = await listChartsWithObjects(db, [song2, song1]);
		expect(rows).toEqual([
			{
				chartId: chart1,
				simfileId: song1,
				label: 'BASIC',
				level: 5,
				r2Key: `${song1}/chart.dtx`,
				size: null,
				uploaded: null
			},
			{
				chartId: chart2,
				simfileId: song1,
				label: 'ADV',
				level: 5,
				r2Key: `${song1}/missing.dtx`,
				size: null,
				uploaded: null
			},
			{
				chartId: otherSongChart,
				simfileId: song2,
				label: 'EXT',
				level: 5,
				r2Key: `${song2}/chart.dtx`,
				size: 222,
				uploaded: '2026-01-01T00:00:00.000Z'
			}
		]);
	});

	it('returns empty inventory and chart results for empty or unknown input', async () => {
		const songId = await seedInventorySong();
		expect(await listSimfileObjects(db, [])).toEqual(new Map());
		expect((await listSimfileObjects(db, [songId])).get(songId)).toEqual([]);
		expect(await listChartsWithObjects(db, [])).toEqual([]);
		expect(await listChartsWithObjects(db, [999])).toEqual([]);
	});
});
