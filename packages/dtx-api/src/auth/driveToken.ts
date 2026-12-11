import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { decryptOAuthToken } from 'better-auth/oauth2';
import { createAuth } from './auth';
import * as authSchema from './schema';
import { validateDriveAccess, type DriveFetch } from '../services/driveBackup';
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
	/** True only when a live read-only Drive request succeeded. */
	hasUsableAccessToken: boolean;
};

type GoogleAccountRow = {
	id: string;
	scope: string | null;
	refreshToken: string | null;
};

type TokenResolution =
	| { kind: 'token'; accessToken: string }
	| { kind: 'authorization-rejected' }
	| { kind: 'transient' };

export type DriveTokenDeps = { fetchImpl?: DriveFetch };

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
 * Better Auth's getAccessToken discards the provider error cause, so a
 * rejected (revoked) refresh grant is indistinguishable from a transient
 * failure there. On token-resolution failure only, classify with one
 * direct refresh grant against Google's token endpoint: `invalid_grant`
 * means the user must reconnect; anything else stays transient. The
 * decrypted refresh token is used in-memory only and never logged.
 * Our auth config always uses a single string secret, so BA's
 * secretConfig is that string (see createAuthOptions).
 */
const classifyRefreshFailure = async (
	env: Env,
	row: GoogleAccountRow,
	deps: DriveTokenDeps
): Promise<TokenResolution> => {
	const fetchImpl = deps.fetchImpl ?? fetch;
	try {
		const refreshToken = await decryptOAuthToken(row.refreshToken!, {
			options: { account: { encryptOAuthTokens: true } },
			secretConfig: env.BETTER_AUTH_SECRET
		} as unknown as Parameters<typeof decryptOAuthToken>[1]);
		const response = await fetchImpl('https://oauth2.googleapis.com/token', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'refresh_token',
				refresh_token: refreshToken,
				client_id: env.GOOGLE_AUTH_CLIENT_ID,
				client_secret: env.GOOGLE_AUTH_CLIENT_SECRET
			})
		});
		if (response.ok) {
			const data = (await response.json()) as { access_token?: string };
			// BA failed transiently but a fresh token was just minted; it is
			// not persisted here — the next BA call will refresh/persist.
			return data.access_token
				? { kind: 'token', accessToken: data.access_token }
				: { kind: 'transient' };
		}
		const error = await response
			.clone()
			.json()
			.then((body: unknown) => (body as { error?: string })?.error)
			.catch(() => undefined);
		return error === 'invalid_grant'
			? { kind: 'authorization-rejected' }
			: { kind: 'transient' };
	} catch {
		return { kind: 'transient' };
	}
};

const resolveDriveToken = async (
	env: Env,
	userId: string,
	row: GoogleAccountRow,
	deps: DriveTokenDeps
): Promise<TokenResolution> => {
	try {
		const tokens = await createAuth(env).api.getAccessToken({
			body: { accountId: row.id, userId }
		});
		return tokens?.accessToken
			? { kind: 'token', accessToken: tokens.accessToken }
			: { kind: 'transient' };
	} catch {
		return classifyRefreshFailure(env, row, deps);
	}
};

/**
 * Trusted server-only access-token resolution for the selected owned row.
 * Calls Better Auth without request/session headers; the token is returned
 * only to Worker code and must never reach a response, log, or IPC payload.
 * Returns null when the row is not an owned Google row with the Drive scope
 * and a refresh token, or when no usable token can be resolved.
 */
export const getDriveAccessToken = async (
	env: Env,
	userId: string,
	accountId?: string,
	deps: DriveTokenDeps = {}
): Promise<string | null> => {
	const row = await selectOwnedGoogleAccount(env, userId, accountId);
	if (!row || !hasDriveReadonlyScope(row.scope) || !row.refreshToken) return null;
	const resolution = await resolveDriveToken(env, userId, row, deps);
	return resolution.kind === 'token' ? resolution.accessToken : null;
};

/**
 * Owner-only probe used by the web setup status (Task 0 slice; reused by
 * Task 1 driveBackupStatus). `userId` must come from the authenticated
 * session, never from a request parameter. `ready` requires a live
 * read-only Drive request to succeed with the resolved token; a cached
 * token alone is never reported as a live grant. Authorization failures
 * (revoked refresh grant, Drive 401/insufficient permission) map to
 * `reconnect-required`; transient provider failures map to `unavailable`.
 */
export const probeDriveGrant = async (
	env: Env,
	userId: string,
	accountId?: string,
	deps: DriveTokenDeps = {}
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
	const base = {
		hasGoogleAccount: true,
		hasDriveReadonlyScope: scopeOk,
		hasRefreshToken: refreshOk
	};
	const resolution = await resolveDriveToken(env, userId, row, deps);
	if (resolution.kind === 'authorization-rejected') {
		return { ...base, status: 'reconnect-required', hasUsableAccessToken: false };
	}
	if (resolution.kind === 'transient') {
		return { ...base, status: 'unavailable', hasUsableAccessToken: false };
	}
	const validation = await validateDriveAccess(resolution.accessToken, deps.fetchImpl ?? fetch);
	return {
		...base,
		status:
			validation === 'ok'
				? 'ready'
				: validation === 'authorization-rejected'
					? 'reconnect-required'
					: 'unavailable',
		hasUsableAccessToken: validation === 'ok'
	};
};
