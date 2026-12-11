import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { decryptOAuthToken, setTokenUtil } from 'better-auth/oauth2';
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

type TokenEndpointContext = Parameters<typeof decryptOAuthToken>[1];

/**
 * Minimal BA context for token encrypt/decrypt helpers. Our auth config
 * always uses a single string secret, so BA's secretConfig is that string
 * (see createAuthOptions).
 */
const tokenContext = (env: Env): TokenEndpointContext =>
	({
		options: { account: { encryptOAuthTokens: true } },
		secretConfig: env.BETTER_AUTH_SECRET
	}) as unknown as TokenEndpointContext;

/**
 * One direct refresh grant against Google's token endpoint. Used both to
 * classify Better Auth token-resolution failures (BA discards the provider
 * error cause, so `invalid_grant` would otherwise look transient) and to
 * retry once after Drive rejects a cached access token with 401 while the
 * refresh token may still be valid. On success the minted tokens are
 * persisted encrypted exactly like BA's refresh path (a replacement
 * refresh token only when Google returns one). Tokens are handled
 * in-memory only and never logged.
 */
const attemptDirectRefresh = async (
	env: Env,
	row: GoogleAccountRow,
	deps: DriveTokenDeps
): Promise<TokenResolution> => {
	const fetchImpl = deps.fetchImpl ?? fetch;
	try {
		const ctx = tokenContext(env);
		const refreshToken = await decryptOAuthToken(row.refreshToken!, ctx);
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
			const data = (await response.json()) as {
				access_token?: string;
				refresh_token?: string;
				expires_in?: number;
				refresh_token_expires_in?: number;
			};
			if (!data.access_token) return { kind: 'transient' };
			const orm = drizzle(env.DB, { schema: authSchema });
			await orm
				.update(authSchema.account)
				.set({
					accessToken: await setTokenUtil(data.access_token, ctx),
					accessTokenExpiresAt: data.expires_in
						? new Date(Date.now() + data.expires_in * 1000)
						: undefined,
					...(data.refresh_token
						? { refreshToken: await setTokenUtil(data.refresh_token, ctx) }
						: {}),
					...(data.refresh_token_expires_in
						? {
								refreshTokenExpiresAt: new Date(
									Date.now() + data.refresh_token_expires_in * 1000
								)
							}
						: {})
				})
				.where(eq(authSchema.account.id, row.id));
			return { kind: 'token', accessToken: data.access_token };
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
		return attemptDirectRefresh(env, row, deps);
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
	let validation = await validateDriveAccess(resolution.accessToken, deps.fetchImpl ?? fetch);
	if (validation === 'unauthorized') {
		// The cached access token was rejected, but the refresh token may
		// still be valid: retry once with a freshly minted token and only
		// ask for reconnection when that refresh is itself rejected.
		const refreshed = await attemptDirectRefresh(env, row, deps);
		if (refreshed.kind === 'authorization-rejected') {
			return { ...base, status: 'reconnect-required', hasUsableAccessToken: false };
		}
		if (refreshed.kind === 'transient') {
			return { ...base, status: 'unavailable', hasUsableAccessToken: false };
		}
		validation = await validateDriveAccess(refreshed.accessToken, deps.fetchImpl ?? fetch);
	}
	return {
		...base,
		status:
			validation === 'ok'
				? 'ready'
				: validation === 'authorization-rejected' || validation === 'unauthorized'
					? 'reconnect-required'
					: 'unavailable',
		hasUsableAccessToken: validation === 'ok'
	};
};
