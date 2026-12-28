import type { SimfileModel } from '@dtx/common';
import type { DtxmaniaChart, DtxmaniaSong, ScorePayload } from './generated/native-api-contracts';

const best: ScorePayload = {
	isBest: true,
	score: 950000,
	achievementRate: null,
	rankLabel: null,
	cleared: null,
	perfect: 500,
	great: 30,
	good: 10,
	poor: 5,
	miss: 2,
	performedAt: null,
	displayOrder: null
};

let nextId = 1;

/** A drum chart. `rate` null is a chart that was never played. */
export const localChart = (
	difficultyLabel: string,
	{
		level = [55, 0],
		rate = 80,
		plays = rate === null ? 0 : 3,
		clears = rate === null ? 0 : 1,
		rank = 'S',
		score = 950000,
		...rest
	}: {
		level?: [number, number];
		rate?: number | null;
		plays?: number;
		clears?: number;
		rank?: string;
		score?: number;
	} & Partial<DtxmaniaChart> = {}
): DtxmaniaChart => ({
	chartId: nextId++,
	difficultyLevel: 0,
	difficultyLabel,
	drumLevel: level[0],
	drumLevelDec: level[1],
	fileHash: '',
	clearMeter: null,
	aggregate: {
		playCount: plays,
		clearCount: clears,
		fullCombo: false,
		maxCombo: 0,
		bestAchievementRate: rate,
		bestRankLabel: rate === null ? null : rank,
		lastPlayedAt: null
	},
	best: rate === null ? null : { ...best, score },
	recent: [],
	...rest
});

export const localSong = (
	title: string,
	artist: string,
	charts: DtxmaniaChart[] = [localChart('BASIC')],
	coverPath: string | null = null
): DtxmaniaSong => ({ songId: nextId++, title, artist, genre: '', coverPath, charts });

/** Charts are `[id, label, raw level]`. */
export const cloudSong = (
	id: number,
	title: string,
	artist: string,
	charts: [number, string, number][] = [[id * 10, 'BASIC', 55]]
): SimfileModel => ({
	id,
	title,
	artist,
	bpm: 120,
	displayId: null,
	userId: 'user-1',
	googleDriveFileId: null,
	isPublished: true,
	downloadUrl: null,
	previewUrl: null,
	videoPreviewUrl: null,
	publishDate: '2026-01-01',
	createdAt: '',
	updatedAt: '',
	dtxFiles: charts.map(([chartId, label, level]) => ({ id: chartId, label, level }))
});
