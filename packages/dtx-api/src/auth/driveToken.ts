import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { createAuth } from './auth';
import * as authSchema from './schema';
import type { Env } from '../env';

/** Incremental scope requested only by the explicit Enable/Reconnect action. */
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

export type DriveGrantStatus = 'ready' | 'setup-required' | 'reconnect-required' | 'unavailable';

/** Sanitized grant state: booleans only, never token material. */
export type DriveGrantProbe = {
	status: DriveGrantStatus;
	hasGoogleAccount: boolean;
	hasDriveReadonlyScope: boolean;
	hasRefreshToken: boolean;
	hasUsableAccessToken: boolean;
};

type GoogleAccountRow = {
	id: string;
	scope: string | null;
	refreshToken: string | null;
};

/** Better Auth 1.7.29 stores scopes comma-separated; also tolerate spaces. */
export const parseStoredScopes = (scope: string | null | undefined): string[] =>
	(scope ?? '')
		.split(/[,\s]+/)
		.map((entry) => entry.trim())
		.filter(Boolean);

export const hasDriveReadonlyScope = (scope: string | null | undefined): boolean =>
	parseStoredScopes(scope).includes(DRIVE_READONLY_SCOPE);

/**
 * Selects the owner's existing Google account row (never a caller-supplied
 * user id). When `accountId` is given it must be that row; a wrong-account
 * selection resolves to null instead of falling back to another linked row.
 */
export const selectOwnedGoogleAccount = async (
	env: Env,
	userId: string,
	accountId?: string
): Promise<GoogleAccountRow | null> => {
	const orm = drizzle(env.DB, { schema: authSchema });
	const rows = await orm
		.select({
			id: authSchema.account.id,
			scope: authSchema.account.scope,
			refreshToken: authSchema.account.refreshToken
		})
		.from(authSchema.account)
		.where(
			and(eq(authSchema.account.userId, userId), eq(authSchema.account.providerId, 'google'))
		);
	const row = accountId ? rows.find((candidate) => candidate.id === accountId) : rows[0];
	return row ?? null;
};

/**
 * Trusted server-only access-token resolution for the selected owned row.
 * Calls Better Auth without request/session headers; the token is returned
 * only to Worker code and must never reach a response, log, or IPC payload.
 * Returns null when the row is not an owned Google row with the Drive scope
 * and a refresh token, or when the provider cannot mint a token.
 */
export const getDriveAccessToken = async (
	env: Env,
	userId: string,
	accountId?: string
): Promise<string | null> => {
	const row = await selectOwnedGoogleAccount(env, userId, accountId);
	if (!row || !hasDriveReadonlyScope(row.scope) || !row.refreshToken) return null;
	try {
		const tokens = await createAuth(env).api.getAccessToken({
			body: { accountId: row.id, userId }
		});
		return tokens?.accessToken ?? null;
	} catch {
		return null;
	}
};

/**
 * Owner-only probe used by the web setup status (Task 0 slice; reused by
 * Task 1 driveBackupStatus). `userId` must come from the authenticated
 * session, never from a request parameter. Transient provider failures map
 * to `unavailable`, not to a revoked grant.
 */
export const probeDriveGrant = async (
	env: Env,
	userId: string,
	accountId?: string
): Promise<DriveGrantProbe> => {
	const row = await selectOwnedGoogleAccount(env, userId, accountId);
	if (!row) {
		return {
			status: 'setup-required',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false
		};
	}
	const scopeOk = hasDriveReadonlyScope(row.scope);
	const refreshOk = Boolean(row.refreshToken);
	if (!scopeOk || !refreshOk) {
		return {
			status: 'reconnect-required',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: scopeOk,
			hasRefreshToken: refreshOk,
			hasUsableAccessToken: false
		};
	}
	const token = await getDriveAccessToken(env, userId, row.id);
	return {
		status: token ? 'ready' : 'unavailable',
		hasGoogleAccount: true,
		hasDriveReadonlyScope: scopeOk,
		hasRefreshToken: refreshOk,
		hasUsableAccessToken: Boolean(token)
	};
};
