/** A chart that was left out of an upload. */
export type SkippedChart = { chartId: string; reason: string };

/** Answer of the `upload_scores` command. */
export type UploadScoresResult = {
	success: boolean;
	data?: { updatedCharts: number; insertedScores: number; skipped: SkippedChart[] };
	error?: string;
};
