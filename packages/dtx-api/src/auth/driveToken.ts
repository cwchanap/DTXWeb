import { and, asc, eq, isNull, type Column, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { decryptOAuthToken, setTokenUtil } from 'better-auth/oauth2';
import * as authSchema from './schema';
import { validateDriveAccess, type DriveFetch } from '../services/driveBackup';
import type { Env } from '../env';

/** Incremental scope requested only by the explicit Enable/Reconnect action. */
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
/** Requested together with read-only, to publish ZIPs into a picked folder. */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** The only Drive scopes this app may request, store or use. */
export const ALLOWED_DRIVE_SCOPES: ReadonlySet<string> = new Set([
	DRIVE_READONLY_SCOPE,
	DRIVE_FILE_SCOPE
]);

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

/**
 * Full selected credential state of an owned Google row. Snapshotted
 * before any refresh and re-checked afterwards: a reset/reconnect that
 * lands mid-refresh changes some field here (even when it retains the
 * same refresh token), and must never be overwritten or reported ready.
 */
export type GoogleAccountRow = {
	id: string;
	userId: string;
	scope: string | null;
	accessToken: string | null;
	refreshToken: string | null;
	idToken: string | null;
	accessTokenExpiresAt: Date | null;
	refreshTokenExpiresAt: Date | null;
	updatedAt: Date | null;
};

const sameSnapshotValue = (a: unknown, b: unknown): boolean => {
	if (a instanceof Date || b instanceof Date) {
		return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
	}
	return a === b;
};

const sameCredentialSnapshot = (a: GoogleAccountRow, b: GoogleAccountRow): boolean =>
	a.id === b.id &&
	a.userId === b.userId &&
	sameSnapshotValue(a.scope, b.scope) &&
	sameSnapshotValue(a.accessToken, b.accessToken) &&
	sameSnapshotValue(a.refreshToken, b.refreshToken) &&
	sameSnapshotValue(a.idToken, b.idToken) &&
	sameSnapshotValue(a.accessTokenExpiresAt, b.accessTokenExpiresAt) &&
	sameSnapshotValue(a.refreshTokenExpiresAt, b.refreshTokenExpiresAt) &&
	sameSnapshotValue(a.updatedAt, b.updatedAt);

type TokenResolution =
	| {
			kind: 'token';
			accessToken: string;
			/**
			 * Credential snapshot current after resolution: the freshly
			 * re-read row when this resolution persisted a refresh, else
			 * the originally selected row. The 401 retry in
			 * `runWithDriveToken` guards its refresh with this snapshot,
			 * so a second refresh can persist after a first one.
			 */
			row: GoogleAccountRow;
	  }
	// False when the refresh succeeded but no longer grants drive.readonly.
	| { kind: 'authorization-rejected'; hasDriveReadonlyScope: boolean }
	| { kind: 'unexpected-scopes' }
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

export const hasDriveFileScope = (scope: string | null | undefined): boolean =>
	parseStoredScopes(scope).includes(DRIVE_FILE_SCOPE);

const DRIVE_SCOPE_PREFIX = 'https://www.googleapis.com/auth/drive';

/**
 * Drive scopes in an explicitly returned or stored scope list that this
 * app must never accept: any `auth/drive*` scope outside
 * `ALLOWED_DRIVE_SCOPES` (and, when `consentEnabled` is false, every
 * Drive scope). Non-Drive scopes are ignored — providers may return
 * unrelated OIDC scopes legitimately. Accepts BA's parsed string[]
 * form and the space/comma-joined string form used on Google token
 * responses and stored rows. Membership of an allowed scope alone is
 * not a boundary: a token carrying a broader Drive grant must be
 * rejected even when the allowed scopes are also present.
 */
export const findUnexpectedDriveScopes = (
	returned: string[] | string | null | undefined,
	consentEnabled: boolean
): string[] => {
	const tokens = (
		Array.isArray(returned)
			? returned.flatMap((entry) => entry.split(/[\s,]+/))
			: parseStoredScopes(returned)
	).filter(Boolean);
	return tokens.filter(
		(token) =>
			token.startsWith(DRIVE_SCOPE_PREFIX) &&
			(!consentEnabled || !ALLOWED_DRIVE_SCOPES.has(token))
	);
};

/**
 * Publishing is allowed on a grant that holds both Drive scopes and a
 * refresh token, with no broader Drive grant.
 */
export const isPublishingAllowed = (
	row: Pick<GoogleAccountRow, 'scope' | 'refreshToken'>
): boolean =>
	Boolean(row.refreshToken) &&
	hasDriveReadonlyScope(row.scope) &&
	hasDriveFileScope(row.scope) &&
	findUnexpectedDriveScopes(row.scope, true).length === 0;

/**
 * Selects the owner's existing Google account row (never a caller-supplied
 * user id). When `accountId` is given it must be that row; a wrong-account
 * selection resolves to null instead of falling back to another linked row.
 * Without one, the earliest-created row wins (id tiebreak) so multi-row
 * defaults are deterministic; callers with several rows should pass an
 * explicit account id (the account page selector does).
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
			userId: authSchema.account.userId,
			scope: authSchema.account.scope,
			accessToken: authSchema.account.accessToken,
			refreshToken: authSchema.account.refreshToken,
			idToken: authSchema.account.idToken,
			accessTokenExpiresAt: authSchema.account.accessTokenExpiresAt,
			refreshTokenExpiresAt: authSchema.account.refreshTokenExpiresAt,
			updatedAt: authSchema.account.updatedAt
		})
		.from(authSchema.account)
		.where(
			and(eq(authSchema.account.userId, userId), eq(authSchema.account.providerId, 'google'))
		)
		.orderBy(asc(authSchema.account.createdAt), asc(authSchema.account.id));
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

/** `col = value`, or `col IS NULL` when the snapshot value is null. */
const eqOrNull = (column: Column, value: unknown): SQL => {
	if (value === null || value === undefined) return isNull(column);
	return eq(column, value as never);
};

/**
 * One direct refresh grant against Google's token endpoint — the ONLY
 * refresh path for Drive tokens (BA's `getAccessToken` is never called on
 * this path, so its unconditional refresh-persist can never race a
 * reset/reconnect). Used to resolve an expired/missing access token and
 * to retry once after Drive rejects a cached access token with 401. On
 * success the minted tokens are persisted encrypted exactly like BA's
 * refresh path (a replacement refresh token only when Google returns
 * one). A returned scope list narrows the stored Drive scopes to the
 * ones Google still grants, and a grant left without drive.readonly is
 * rejected once that narrowing is persisted. The row is then re-read so
 * the returned snapshot carries the newly persisted state forward (the
 * 401 retry guards its own refresh with it). The persist is conditional
 * on the FULL selected credential snapshot still matching (refresh and
 * access ciphertexts, scope, id
 * token, both expiries, updatedAt) — if a reset/reconnect changed the
 * row while the refresh was in flight (even a reconnect retaining the
 * same refresh token), the write is skipped and the stale result is
 * treated as transient, never as a usable grant. The one exception is
 * a concurrent refresh of the same grant winning the conditional
 * update first: the winner's persisted token is re-read and reused
 * only when its scope matches the list this call computed, its id-token is
 * unchanged, and its refresh token is unchanged or rotated to this call's
 * minted token. Tokens are handled in-memory only and never logged.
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
				scope?: string;
			};
			if (!data.access_token) return { kind: 'transient' };
			// Effective-grant boundary: when Google explicitly returns the
			// granted scope set on refresh, a Drive grant outside the
			// allowed scopes must never be persisted or used (stored
			// scope metadata alone does not bound the refresh grant). An
			// absent scope keeps the stored metadata.
			if (findUnexpectedDriveScopes(data.scope, true).length > 0) {
				return { kind: 'unexpected-scopes' };
			}
			// A returned scope list is the grant as it is now: stored Drive scopes it no
			// longer names are dropped. An absent list keeps the stored metadata.
			const granted = data.scope ? parseStoredScopes(data.scope) : null;
			const stored = parseStoredScopes(row.scope);
			const kept = granted
				? stored.filter(
						(entry) => !entry.startsWith(DRIVE_SCOPE_PREFIX) || granted.includes(entry)
					)
				: stored;
			const scope = kept.length < stored.length ? kept.join(',') : row.scope;
			const encryptedAccess = await setTokenUtil(data.access_token, ctx);
			const encryptedRefresh = data.refresh_token
				? await setTokenUtil(data.refresh_token, ctx)
				: undefined;
			const accessExpiresAt = data.expires_in
				? new Date(Date.now() + data.expires_in * 1000)
				: undefined;
			const refreshExpiresAt = data.refresh_token_expires_in
				? new Date(Date.now() + data.refresh_token_expires_in * 1000)
				: undefined;
			const orm = drizzle(env.DB, { schema: authSchema });
			const updated = (await orm
				.update(authSchema.account)
				.set({
					accessToken: encryptedAccess,
					...(accessExpiresAt ? { accessTokenExpiresAt: accessExpiresAt } : {}),
					...(encryptedRefresh ? { refreshToken: encryptedRefresh } : {}),
					...(refreshExpiresAt ? { refreshTokenExpiresAt: refreshExpiresAt } : {}),
					...(scope !== row.scope ? { scope } : {})
				})
				.where(
					and(
						eq(authSchema.account.id, row.id),
						eq(authSchema.account.userId, row.userId),
						eq(authSchema.account.providerId, 'google'),
						eqOrNull(authSchema.account.refreshToken, row.refreshToken),
						eqOrNull(authSchema.account.accessToken, row.accessToken),
						eqOrNull(authSchema.account.scope, row.scope),
						eqOrNull(authSchema.account.idToken, row.idToken),
						eqOrNull(authSchema.account.accessTokenExpiresAt, row.accessTokenExpiresAt),
						eqOrNull(
							authSchema.account.refreshTokenExpiresAt,
							row.refreshTokenExpiresAt
						),
						eqOrNull(authSchema.account.updatedAt, row.updatedAt)
					)
				)) as { meta?: { changes?: number } };
			// Conditional update missed. Two races land here: a concurrent
			// refresh of the SAME grant won the update first, or a
			// reset/reconnect superseded the grant mid-refresh. Re-read
			// the row: only reuse the winner's token when the row still
			// belongs to this grant — scope matching the list this call
			// computed, id-token unchanged, and the refresh token
			// unchanged (or rotated to the token this call minted). A reset
			// clears/replaces those fields and a reconnect rewrites the scope
			// and id-token, so both stay transient and never restore or
			// overwrite newer credential state.
			if ((updated.meta?.changes ?? 0) === 0) {
				const current = await selectOwnedGoogleAccount(env, row.userId, row.id);
				if (!current?.accessToken || !current.refreshToken) return { kind: 'transient' };
				if (
					current.scope !== scope ||
					current.idToken !== row.idToken ||
					!hasDriveReadonlyScope(current.scope)
				) {
					return { kind: 'transient' };
				}
				const sameRefreshToken =
					current.refreshToken === row.refreshToken ||
					current.refreshToken === encryptedRefresh ||
					(data.refresh_token !== undefined &&
						(await decryptOAuthToken(current.refreshToken, ctx)) ===
							data.refresh_token);
				if (!sameRefreshToken) return { kind: 'transient' };
				const winnerToken = await decryptOAuthToken(current.accessToken, ctx);
				if (!winnerToken) return { kind: 'transient' };
				return { kind: 'token', accessToken: winnerToken, row: current };
			}
			// Carry the just-persisted snapshot forward: a follow-up
			// refresh (401 retry) guards on the new stored state, not
			// the pre-refresh snapshot it would no longer match.
			const fresh = await selectOwnedGoogleAccount(env, row.userId, row.id);
			if (!fresh) return { kind: 'transient' };
			// Bind the minted token to THIS conditional update's snapshot:
			// the re-read row must carry exactly the ciphertexts, expiries and
			// scope just persisted. A reset/reconnect landing between the update
			// and this re-read supersedes the grant — the pre-reset token
			// must never be paired with the post-reset row (dependent
			// writes such as saving a root read this pairing as authority).
			const boundToPersistedSnapshot =
				fresh.accessToken === encryptedAccess &&
				(encryptedRefresh
					? fresh.refreshToken === encryptedRefresh
					: fresh.refreshToken === row.refreshToken) &&
				(!accessExpiresAt ||
					sameSnapshotValue(fresh.accessTokenExpiresAt, accessExpiresAt)) &&
				(!refreshExpiresAt ||
					sameSnapshotValue(fresh.refreshTokenExpiresAt, refreshExpiresAt)) &&
				fresh.scope === scope &&
				fresh.idToken === row.idToken;
			if (!boundToPersistedSnapshot) return { kind: 'transient' };
			if (!hasDriveReadonlyScope(scope)) {
				return { kind: 'authorization-rejected', hasDriveReadonlyScope: false };
			}
			return { kind: 'token', accessToken: data.access_token, row: fresh };
		}
		const error = await response
			.clone()
			.json()
			.then((body: unknown) => (body as { error?: string })?.error)
			.catch(() => undefined);
		return error === 'invalid_grant'
			? { kind: 'authorization-rejected', hasDriveReadonlyScope: true }
			: { kind: 'transient' };
	} catch {
		return { kind: 'transient' };
	}
};

/**
 * Token resolution for the selected snapshot — entirely local to this
 * module; BA's `getAccessToken` is never called for Drive tokens. Pinned
 * BA 1.7.29 decides expiry at call time (within five seconds of expiry
 * counts as expired) and then refreshes internally, persisting with an
 * unconditional by-id update — a token crossing that threshold between
 * our snapshot check and BA's would let BA's write restore/overwrite a
 * reset/reconnect that landed meanwhile. So expiry is decided here, on
 * the snapshot: expired or missing access tokens take the conditional
 * direct refresh only, and unexpired tokens are decrypted read-only
 * with BA's `decryptOAuthToken` util. The decrypted result is trusted
 * only after re-reading the row and confirming the snapshot is intact.
 */
const resolveDriveToken = async (
	env: Env,
	userId: string,
	row: GoogleAccountRow,
	deps: DriveTokenDeps,
	minTokenLifetimeMs: number
): Promise<TokenResolution> => {
	const expired =
		row.accessTokenExpiresAt !== null &&
		row.accessTokenExpiresAt.getTime() - Date.now() < minTokenLifetimeMs;
	if (!row.accessToken || expired) return attemptDirectRefresh(env, row, deps);
	try {
		const accessToken = await decryptOAuthToken(row.accessToken, tokenContext(env));
		if (!accessToken) return { kind: 'transient' };
		const current = await selectOwnedGoogleAccount(env, userId, row.id);
		if (!current || !sameCredentialSnapshot(row, current)) return { kind: 'transient' };
		return { kind: 'token', accessToken, row };
	} catch {
		return attemptDirectRefresh(env, row, deps);
	}
};

/** One Drive operation against a resolved token, classified for retry. */
export type DriveOpResult<T> =
	| { kind: 'ok'; value: T }
	| { kind: 'unauthorized' }
	| { kind: 'authorization-rejected' }
	| { kind: 'unavailable' }
	| { kind: 'incomplete' };

export type DriveRunResult<T> =
	| {
			kind: 'ok';
			value: T;
			/**
			 * Credential snapshot the minted token is bound to (the row
			 * returned by the conditional refresh update, or the verified
			 * selected row). Dependent writes (root save, link, draft)
			 * embed this snapshot's predicate in their own atomic
			 * conditional statement, so a reset/reconnect landing after the
			 * operation fails the write instead of persisting under a
			 * superseded grant.
			 */
			grantSnapshot: GoogleAccountRow;
	  }
	| {
			kind: 'reconnect-required';
			hasDriveReadonlyScope: boolean;
			hasRefreshToken: boolean;
	  }
	| { kind: 'setup-required' }
	| { kind: 'unavailable' };

export type DriveRunOptions = {
	/**
	 * Minimum time the cached access token must still have. A token that
	 * expires sooner is refreshed first through the existing direct path.
	 * Never lower than the built-in five-second margin.
	 */
	minTokenLifetimeMs?: number;
};

/** Built-in margin: a cached token within five seconds of expiry is refreshed. */
const DEFAULT_MIN_TOKEN_LIFETIME_MS = 5_000;

/**
 * Runs one narrow Drive operation through the trusted token path:
 * selects the owner's row, resolves a token, executes the operation, and
 * on a 401 retries exactly once with a directly refreshed token. A 401
 * from the *refreshed* token is transient (`unavailable`) — the refresh
 * grant itself was accepted, so only a rejected refresh grant
 * (`invalid_grant`) asks the user to reconnect. Incomplete (page-capped)
 * listings surface as `unavailable`, never as ok/ready.
 */
export const runWithDriveToken = async <T>(
	env: Env,
	userId: string,
	accountId: string | undefined,
	deps: DriveTokenDeps,
	operation: (accessToken: string) => Promise<DriveOpResult<T>>,
	options: DriveRunOptions = {}
): Promise<DriveRunResult<T>> => {
	const row = await selectOwnedGoogleAccount(env, userId, accountId);
	if (!row) return { kind: 'setup-required' };
	const scopeOk = hasDriveReadonlyScope(row.scope);
	const refreshOk = Boolean(row.refreshToken);
	// Exclusion, not just membership: a stored scope carrying any broader
	// Drive grant alongside (or instead of) the allowed scopes is not a
	// usable grant, whatever the metadata claims.
	if (!scopeOk || !refreshOk || findUnexpectedDriveScopes(row.scope, true).length > 0) {
		return {
			kind: 'reconnect-required',
			hasDriveReadonlyScope: scopeOk,
			hasRefreshToken: refreshOk
		};
	}
	const minTokenLifetimeMs = Math.max(
		DEFAULT_MIN_TOKEN_LIFETIME_MS,
		options.minTokenLifetimeMs ?? 0
	);
	const resolution = await resolveDriveToken(env, userId, row, deps, minTokenLifetimeMs);
	if (resolution.kind === 'unexpected-scopes') {
		return {
			kind: 'reconnect-required',
			hasDriveReadonlyScope: true,
			hasRefreshToken: true
		};
	}
	if (resolution.kind === 'authorization-rejected') {
		return {
			kind: 'reconnect-required',
			hasDriveReadonlyScope: resolution.hasDriveReadonlyScope,
			hasRefreshToken: true
		};
	}
	if (resolution.kind === 'transient') return { kind: 'unavailable' };

	const mapResult = (
		result: DriveOpResult<T>,
		grantSnapshot: GoogleAccountRow
	): DriveRunResult<T> => {
		if (result.kind === 'ok') return { ...result, grantSnapshot };
		if (result.kind === 'authorization-rejected') {
			return {
				kind: 'reconnect-required',
				hasDriveReadonlyScope: true,
				hasRefreshToken: true
			};
		}
		return { kind: 'unavailable' };
	};

	// A reset/reconnect landing while the operation ran supersedes the
	// grant the token was minted from: re-read and require the exact
	// snapshot the token is bound to before reporting success, so no
	// dependent write (root save, link, draft) acts on a dead grant.
	const snapshotStillCurrent = async (snapshot: GoogleAccountRow): Promise<boolean> => {
		const current = await selectOwnedGoogleAccount(env, userId, snapshot.id);
		return current !== null && sameCredentialSnapshot(snapshot, current);
	};

	const first = await operation(resolution.accessToken);
	if (first.kind === 'ok') {
		return (await snapshotStillCurrent(resolution.row))
			? { ...first, grantSnapshot: resolution.row }
			: { kind: 'unavailable' as const };
	}
	if (first.kind !== 'unauthorized') return mapResult(first, resolution.row);

	// Guard the retry refresh with the snapshot resolution left behind
	// (`resolution.row`): when resolution itself refreshed and persisted,
	// the original row no longer matches the stored state and a refresh
	// guarded by it could never persist.
	const refreshed = await attemptDirectRefresh(env, resolution.row, deps);
	if (refreshed.kind === 'unexpected-scopes') {
		return {
			kind: 'reconnect-required',
			hasDriveReadonlyScope: true,
			hasRefreshToken: true
		};
	}
	if (refreshed.kind === 'authorization-rejected') {
		return {
			kind: 'reconnect-required',
			hasDriveReadonlyScope: refreshed.hasDriveReadonlyScope,
			hasRefreshToken: true
		};
	}
	if (refreshed.kind === 'transient') return { kind: 'unavailable' };
	const second = await operation(refreshed.accessToken);
	// Refresh succeeded but Drive still rejects the token: transient
	// (e.g. propagation/config), not a revoked grant.
	if (second.kind === 'unauthorized') return { kind: 'unavailable' };
	if (second.kind === 'ok' && !(await snapshotStillCurrent(refreshed.row))) {
		return { kind: 'unavailable' };
	}
	return mapResult(second, refreshed.row);
};

/**
 * Owner-only probe used by the web setup status (Task 0 slice; reused by
 * Task 1 driveBackupStatus). `userId` must come from the authenticated
 * session, never from a request parameter. `ready` requires a live
 * read-only Drive request to succeed with the resolved token; a cached
 * token alone is never reported as a live grant. Authorization failures
 * (revoked refresh grant, Drive insufficient permission) map to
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
	const run = await runWithDriveToken(env, userId, row.id, deps, async (accessToken) => {
		const validation = await validateDriveAccess(accessToken, deps.fetchImpl ?? fetch);
		return validation === 'ok' ? { kind: 'ok' as const, value: true } : { kind: validation };
	});
	if (run.kind === 'ok') {
		return {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
		};
	}
	if (run.kind === 'reconnect-required') {
		return {
			status: 'reconnect-required',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: run.hasDriveReadonlyScope,
			hasRefreshToken: run.hasRefreshToken,
			hasUsableAccessToken: false
		};
	}
	return {
		status: 'unavailable',
		hasGoogleAccount: true,
		hasDriveReadonlyScope: scopeOk,
		hasRefreshToken: refreshOk,
		hasUsableAccessToken: false
	};
};
