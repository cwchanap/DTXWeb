// Reasons the server gives for a chart it left out (dtx-api score validation).
const REASONS: Record<string, string> = {
	'invalid chart id': 'invalid_chart_id',
	'duplicate chart id': 'duplicate_chart_id',
	'playCount must be a non-negative integer': 'invalid_play_count',
	'clearCount must be a non-negative integer': 'invalid_clear_count',
	'clearCount cannot exceed playCount': 'clear_exceeds_play',
	'no scores provided': 'no_scores',
	'more than one best score': 'multiple_best',
	'more than 5 recent scores': 'too_many_recent',
	'non-best score without displayOrder': 'missing_order',
	'duplicate displayOrder': 'duplicate_order',
	'score must be a non-negative integer': 'invalid_score',
	'achievementRate out of range': 'achievement_out_of_range',
	'invalid performedAt': 'invalid_performed_at',
	'judgment counts must be non-negative integers': 'invalid_judgments',
	'no valid scores after filtering': 'no_valid_scores',
	'best score row invalid': 'best_invalid',
	'chart not found': 'chart_not_found',
	'write failed': 'write_failed'
};

// These end with a limit that the server can change.
const REASON_PREFIXES: Record<string, string> = {
	'too many scores': 'too_many_scores',
	'too many charts': 'too_many_charts',
	'displayOrder out of range': 'order_out_of_range',
	'rankLabel must be one of': 'unknown_rank'
};

/** The translation key of a skip reason, or null for a reason this version doesn't know. */
export const skipReasonKey = (reason: string): string | null => {
	const name =
		REASONS[reason] ??
		Object.entries(REASON_PREFIXES).find(([prefix]) => reason.startsWith(prefix))?.[1];
	return name ? `score.skip.${name}` : null;
};
