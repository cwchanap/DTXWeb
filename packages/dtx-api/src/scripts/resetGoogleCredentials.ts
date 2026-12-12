import type { D1Database } from '@cloudflare/workers-types';

/**
 * One-time Google-provider credential reset for the encryptOAuthTokens
 * rollout (HPA-1191 Task 0). Nulls every stored Google credential value while
 * preserving the account row identity (id, account_id/subject, user link),
 * users, passwords, sessions, and all non-Google rows. Never run on startup;
 * operators run the reviewed SQL equivalent per authorized environment (see
 * docs/superpowers/hpa-1191-drive-oauth-runbook.md) after encrypted writers
 * are live and before Drive consent is exposed. This does not revoke grants
 * at Google. Counts only — never selects token values.
 */
export type ResetGoogleCredentialsResult = {
	googleAccountRows: number;
	clearedRows: number;
	rowsWithAnyCredentialRemaining: number;
};

const CLEARED_COLUMNS =
	'access_token = NULL, refresh_token = NULL, id_token = NULL, ' +
	'access_token_expires_at = NULL, refresh_token_expires_at = NULL, scope = NULL';

export const resetGoogleCredentials = async (
	db: D1Database
): Promise<ResetGoogleCredentialsResult> => {
	const before = await db
		.prepare('SELECT COUNT(*) AS cnt FROM account WHERE provider_id = ?')
		.bind('google')
		.first<{ cnt: number }>();
	const cleared = await db
		.prepare(`UPDATE account SET ${CLEARED_COLUMNS} WHERE provider_id = ?`)
		.bind('google')
		.run();
	const remaining = await db
		.prepare(
			`SELECT COUNT(*) AS cnt FROM account
			 WHERE provider_id = ?
			   AND (access_token IS NOT NULL OR refresh_token IS NOT NULL OR id_token IS NOT NULL
			        OR access_token_expires_at IS NOT NULL
			        OR refresh_token_expires_at IS NOT NULL OR scope IS NOT NULL)`
		)
		.bind('google')
		.first<{ cnt: number }>();
	return {
		googleAccountRows: before?.cnt ?? 0,
		clearedRows: cleared.meta.changes,
		rowsWithAnyCredentialRemaining: remaining?.cnt ?? 0
	};
};
