import type { CloudChart } from './scoreMatching';

export type {
	DtxmaniaChart as LocalChartData,
	DtxmaniaSong,
	ScorePayload
} from './generated/native-api-contracts';

export interface CloudSong {
	id: string;
	title: string;
	artist: string;
	isPublished: boolean;
}

// ---------------------------------------------------------------------------
// API result envelopes (Rust → renderer IPC)
//
// The Rust backend (api.rs) wraps every IPC response in one of two shapes:
//   api_success: { success: true,  data: Value }
//   api_failure: { success: false, error: String }
// These envelope types are hoisted here so call sites don't re-declare them
// inline (drift risk).
// ---------------------------------------------------------------------------

/** Standard IPC envelope: `{ success, data?, error? }`. */
export interface ApiResult<T> {
	success: boolean;
	data?: T;
	error?: string;
}

/** A chart excluded from an upload batch (client-side dedup or server-side skip). */
export interface SkippedChart {
	chartId: string;
	reason: string;
}

/** Payload inside `UploadScoresResult.data` on success. */
export interface UploadScoresData {
	updatedCharts: number;
	insertedScores: number;
	skipped: SkippedChart[];
}

/** `fetch_cloud_song_charts` envelope. */
export type FetchCloudSongChartsResult = ApiResult<CloudChart[]>;

/** `upload_scores` envelope. */
export type UploadScoresResult = ApiResult<UploadScoresData>;
