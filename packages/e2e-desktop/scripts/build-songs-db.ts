/**
 * Builds a DTXManiaCX `songs.db` and its cover files from a JSON list of songs.
 *
 * Usage: bun scripts/build-songs-db.ts <songs.json> <output folder>
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export type ScoreFixture = {
	/** Play speed in percent. Every speed is a separate row in the database. */
	speed?: number;
	rate: number;
	score: number;
	plays: number;
	clears: number;
	maxCombo: number;
	fullCombo?: boolean;
	/** 64 characters from 0 to 3. Left out when the game saved none. */
	meter?: string;
	/** Recent plays, newest first, as DTXManiaCX words them. */
	history?: string[];
};

export type ChartFixture = {
	label: string;
	/** `DrumLevel` and `DrumLevelDec`, as the game stores them. */
	level: [number, number];
	/** False for a chart without drums. Its scores are then left over from an earlier version. */
	drums?: boolean;
	scores: ScoreFixture[];
};

export type SongFixture = {
	title: string;
	artist: string;
	/** The image as a data URL. */
	cover?: string;
	charts: ChartFixture[];
};

const DRUMS = 0;
const GUITAR = 1;
const NORMAL_SPEED = 100;
const PLAYED_AT = '2026-11-02 12:00:00';
const UNPLAYED: ScoreFixture = { rate: 0, score: 0, plays: 0, clears: 0, maxCombo: 0 };

const schemaPath = fileURLToPath(new URL('../fixtures/songs-db.sql', import.meta.url));

/** Inserts a row, filling the required columns that the Score page never reads. */
const createInsert = (db: DatabaseSync, table: string) => {
	const required = db
		.prepare(
			`SELECT name, type FROM pragma_table_info('${table}') WHERE "notnull" = 1 AND pk = 0`
		)
		.all() as { name: string; type: string }[];
	const blanks = Object.fromEntries(
		required.map(({ name, type }) => [name, type === 'TEXT' ? '' : 0])
	);

	return (values: Record<string, string | number | null>): number => {
		const row = { ...blanks, ...values };
		const columns = Object.keys(row);
		const result = db
			.prepare(
				`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
			)
			.run(...Object.values(row));
		return Number(result.lastInsertRowid);
	};
};

const writeCover = (folder: string, dataUrl: string): string => {
	const match = /^data:image\/(\w+);base64,(.+)$/s.exec(dataUrl);
	if (!match) throw new Error('A cover must be a base64 image data URL');
	const fileName = `cover.${match[1]}`;
	writeFileSync(join(folder, fileName), Buffer.from(match[2], 'base64'));
	return fileName;
};

export const readSongFixtures = (jsonPath: string): SongFixture[] =>
	JSON.parse(readFileSync(jsonPath, 'utf8')) as SongFixture[];

/** Replaces `<outputDir>/songs.db` and returns its path. */
export const buildSongsDb = (songs: SongFixture[], outputDir: string): string => {
	mkdirSync(outputDir, { recursive: true });
	const dbPath = join(outputDir, 'songs.db');
	rmSync(dbPath, { force: true });

	const db = new DatabaseSync(dbPath);
	db.exec(readFileSync(schemaPath, 'utf8'));
	db.exec('BEGIN');
	const insertSong = createInsert(db, 'Songs');
	const insertChart = createInsert(db, 'SongCharts');
	const insertScore = createInsert(db, 'SongScores');
	const insertHistory = createInsert(db, 'PerformanceHistory');

	songs.forEach((song, songIndex) => {
		const folder = join(outputDir, 'songs', String(songIndex + 1));
		mkdirSync(folder, { recursive: true });
		const cover = song.cover ? writeCover(folder, song.cover) : '';
		const songId = insertSong({ Title: song.title, Artist: song.artist });

		song.charts.forEach((chart, chartIndex) => {
			const hasDrums = chart.drums !== false;
			const chartId = insertChart({
				SongId: songId,
				FilePath: join(folder, `${chartIndex + 1}.dtx`),
				DifficultyLevel: chartIndex + 1,
				DifficultyLabel: chart.label,
				DrumLevel: chart.level[0],
				DrumLevelDec: chart.level[1],
				HasDrumChart: hasDrums ? 1 : 0,
				HasGuitarChart: hasDrums ? 0 : 1,
				PreviewImage: cover,
				FileFormat: '.dtx'
			});
			const save = (instrument: number, score: ScoreFixture): void => {
				const scoreId = insertScore({
					ChartId: chartId,
					Instrument: instrument,
					PlaySpeedPercent: score.speed ?? NORMAL_SPEED,
					BestScore: score.score,
					BestAchievementRate: score.rate,
					FullCombo: score.fullCombo ? 1 : 0,
					PlayCount: score.plays,
					ClearCount: score.clears,
					MaxCombo: score.maxCombo,
					ProgressBar: score.meter ?? '',
					LastPlayedAt: score.plays > 0 ? PLAYED_AT : null
				});
				score.history?.forEach((line, index) =>
					insertHistory({
						SongId: songId,
						SongScoreId: scoreId,
						PerformedAt: PLAYED_AT,
						HistoryLine: line,
						DisplayOrder: index + 1
					})
				);
			};

			for (const score of chart.scores) save(DRUMS, score);
			// The game keeps an empty normal-speed row for every instrument a chart has.
			if (!hasDrums) {
				save(GUITAR, UNPLAYED);
			} else if (!chart.scores.some(({ speed = NORMAL_SPEED }) => speed === NORMAL_SPEED)) {
				save(DRUMS, UNPLAYED);
			}
		});
	});

	db.exec('COMMIT');
	db.close();
	return dbPath;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	const [jsonPath, outputDir] = process.argv.slice(2);
	if (!jsonPath || !outputDir) {
		console.error('Usage: bun scripts/build-songs-db.ts <songs.json> <output folder>');
		process.exit(1);
	}
	console.log(buildSongsDb(readSongFixtures(jsonPath), resolve(outputDir)));
}
