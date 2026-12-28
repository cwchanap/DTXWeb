import type {
	ChartAggregate,
	DtxmaniaChart,
	ScorePayload
} from '../lib/generated/native-api-contracts';
import { nativeErrorText } from '../lib/nativeError';
import type { SkippedChart, UploadScoresResult } from '../lib/scoreTypes';
import { desktopHost } from './desktopHost';

export type ScoreUploadChart = ChartAggregate & { chartId: string; scores: ScorePayload[] };

/** A chart that isn't sent because another chart already uses its cloud chart. */
export type DuplicateChart = { chartId: string; title: string; label: string };

/** A chart with scores that isn't sent because it has no cloud chart. */
export type UnmatchedChart = { title: string; label: string };

export type ScoreUploadResult = {
	updated: number;
	inserted: number;
	skipped: SkippedChart[];
	/** Why the upload stopped, '' when no reason was given, or null when it finished. */
	failure: string | null;
};

/**
 * The server answers a batch that is too large with a single skip for chart
 * '*'. The batch is then halved and sent again, so this is only a first guess.
 */
const INITIAL_BATCH_SIZE = 100;

/** Collects the charts that have scores and a cloud chart. `matches` comes from `matchSongCharts`. */
export const buildScoreUpload = (
	songs: { title: string; charts: DtxmaniaChart[]; matches: (string | null)[] }[]
): {
	charts: ScoreUploadChart[];
	duplicates: DuplicateChart[];
	unmatched: UnmatchedChart[];
} => {
	const charts = new Map<string, ScoreUploadChart>();
	const duplicates: DuplicateChart[] = [];
	const unmatched: UnmatchedChart[] = [];
	for (const { title, charts: localCharts, matches } of songs) {
		localCharts.forEach(({ aggregate, best, recent, difficultyLabel }, index) => {
			const chartId = matches[index];
			const scores = [...(best ? [best] : []), ...recent];
			if (scores.length === 0) return;
			if (chartId === null) unmatched.push({ title, label: difficultyLabel });
			if (!chartId) return;
			if (charts.has(chartId)) {
				duplicates.push({ chartId, title, label: difficultyLabel });
			} else {
				charts.set(chartId, { chartId, ...aggregate, scores });
			}
		});
	}
	return { charts: [...charts.values()], duplicates, unmatched };
};

/** Sends the charts in batches. Batches sent before a failure stay counted. */
export const uploadScores = async (charts: ScoreUploadChart[]): Promise<ScoreUploadResult> => {
	const result: ScoreUploadResult = { updated: 0, inserted: 0, skipped: [], failure: null };
	let batchSize = INITIAL_BATCH_SIZE;
	let sent = 0;
	try {
		while (sent < charts.length) {
			const batch = charts.slice(sent, sent + batchSize);
			const { success, data, error } = await desktopHost.uploadScores<UploadScoresResult>({
				charts: batch
			});
			if (!success || !data) return { ...result, failure: error ?? '' };

			const skipped = data.skipped ?? [];
			if (batch.length > 1 && skipped.some(({ chartId }) => chartId === '*')) {
				batchSize = Math.floor(batchSize / 2);
				continue;
			}
			result.updated += data.updatedCharts;
			result.inserted += data.insertedScores;
			result.skipped.push(...skipped);
			sent += batch.length;
		}
		return result;
	} catch (error) {
		return { ...result, failure: nativeErrorText(error) };
	}
};
