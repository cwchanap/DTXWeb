// @vitest-environment node
//
// Real auth+adapter integration test for the HPA-1191 Task 0 gate slice:
// Better Auth 1.7.29 (createAuthOptions) + drizzleAdapter against a real
// Miniflare D1. Google's token endpoint is stubbed with dummy provider
// tokens and the provider's getUserInfo/refreshAccessToken are replaced with
// dummy implementations, so no network or real credentials are involved.
// All token values below are dummy fixtures, never real grants.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { betterAuth } from 'better-auth';
import { setTokenUtil } from 'better-auth/oauth2';
import { hashPassword } from 'better-auth/crypto';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/d1';
import * as authSchema from './schema';
import { createAuthOptions } from './options';
import {
	DRIVE_FILE_SCOPE,
	DRIVE_READONLY_SCOPE,
	findUnexpectedDriveScopes,
	hasDriveFileScope,
	isPublishingAllowed,
	parseStoredScopes,
	probeDriveGrant,
	runWithDriveToken
} from './driveToken';
import { resetGoogleCredentials } from '../scripts/resetGoogleCredentials';
import worker from '../index';

vi.mock('cloudflare:workers', () => {
	class WorkerEntrypoint {
		protected ctx: unknown;
		protected env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	}
	class DurableObject {
		protected ctx: unknown;
		protected env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	}
	class WorkflowEntrypoint {
		protected ctx: unknown;
		protected env: unknown;
		constructor(ctx: unknown, env: unknown) {
			this.ctx = ctx;
			this.env = env;
		}
	}
	return { WorkerEntrypoint, DurableObject, WorkflowEntrypoint };
});

vi.mock('cloudflare:workflows', () => ({
	NonRetryableError: class NonRetryableError extends Error {
		constructor(message: string, name = 'NonRetryableError') {
			super(message);
			this.name = name;
		}
	}
}));
import type { Env } from '../env';
import type { D1Database } from '@cloudflare/workers-types';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
	.filter((fileName) => /^\d{4}_.+\.sql$/.test(fileName))
	.sort()
	.map((fileName) => ({
		fileName,
		statements: readFileSync(join(MIGRATIONS_DIR, fileName), 'utf8')
			.split('\n')
			.filter((line) => !line.trim().startsWith('--'))
			.join('\n')
			.split(';')
			.map((s) => s.trim())
			.filter(Boolean)
	}));

const OWNER_ID = 'owner-user-1';
const OWNER_EMAIL = 'owner@example.com';
const OTHER_ID = 'other-user-2';
const GOOGLE_SUB = 'google-subject-1';

const DUMMY_ACCESS = 'dummy-access-token-alpha';
const DUMMY_REFRESH = 'dummy-refresh-token-alpha';
const DUMMY_ID_TOKEN = 'dummy-id-token-plaintext-value';
const DUMMY_ACCESS_2 = 'dummy-access-token-bravo';
const DUMMY_ACCESS_3 = 'dummy-access-token-charlie';
const DUMMY_REFRESH_3 = 'dummy-refresh-token-charlie';
/** Any Drive scope outside the two the app asks for. */
const FULL_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

let mf: Miniflare;
let db: D1Database;
let env: Env;
let auth: ReturnType<typeof makeTestAuth>;
let tokenResponse: Record<string, unknown>;
let refreshCalls: string[] = [];
let driveStub: { status: number; body: unknown } = { status: 200, body: { files: [] } };
let tokenStubError: { status: number; body: unknown } | null = null;
let driveStatusQueue: number[] = [];
let tokenEndpointCalls = 0;
let driveStubResponder: ((url: string) => Response) | null = null;
let onTokenEndpoint: (() => Promise<void>) | null = null;
let onProviderRefresh: (() => Promise<void>) | null = null;

const makeTestAuth = (driveBackupConsentEnabled = true) => {
	const options = createAuthOptions({
		baseURL: 'http://localhost:8787',
		secret: env.BETTER_AUTH_SECRET,
		webURL: 'http://localhost:5173',
		cookiePrefix: 'dtx-local',
		googleClientId: 'dummy-google-client-id',
		googleClientSecret: 'dummy-google-client-secret',
		driveBackupConsentEnabled
	});
	const google = options.socialProviders?.google as unknown as Record<string, unknown>;
	google.getUserInfo = async () => ({
		user: {
			id: GOOGLE_SUB,
			name: 'Drive Owner',
			email: OWNER_EMAIL,
			emailVerified: true
		},
		data: { sub: GOOGLE_SUB, email: OWNER_EMAIL, email_verified: true }
	});
	// Refresh returns a new access token and NO replacement refresh token,
	// mirroring Google's usual response shape.
	google.refreshAccessToken = async (refreshToken: string) => {
		refreshCalls.push(refreshToken);
		if (onProviderRefresh) await onProviderRefresh();
		return {
			accessToken: DUMMY_ACCESS_2,
			accessTokenExpiresAt: new Date(Date.now() + 3_600_000)
		};
	};
	return betterAuth({
		...options,
		database: drizzleAdapter(drizzle(db, { schema: authSchema }), { provider: 'sqlite' })
	});
};

const cookieHeader = (response: Response): string =>
	response.headers
		.getSetCookie()
		.map((entry) => entry.split(';')[0])
		.join('; ');

const mergeCookies = (a: string, b: string): string =>
	[a, b]
		.filter(Boolean)
		.join('; ')
		.split('; ')
		.reduce<string[]>((acc, part) => {
			const name = part.split('=')[0];
			const existing = acc.findIndex((entry) => entry.startsWith(`${name}=`));
			if (existing >= 0) acc[existing] = part;
			else acc.push(part);
			return acc;
		}, [])
		.join('; ');

const seedUserWithPassword = async (userId: string, email: string): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			'INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
		)
		.bind(userId, 'Test User', email, now, now)
		.run();
	await db
		.prepare(
			'INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
		)
		.bind(
			`credential-${userId}`,
			userId,
			'credential',
			userId,
			await hashPassword('correct-horse-battery-staple'),
			now,
			now
		)
		.run();
};

const signIn = async (email: string): Promise<string> => {
	const response = await auth.handler(
		new Request('http://localhost:8787/api/auth/sign-in/email', {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: 'http://localhost:5173' },
			body: JSON.stringify({ email, password: 'correct-horse-battery-staple' })
		})
	);
	expect(response.status).toBe(200);
	return cookieHeader(response);
};

/** Runs linkSocial + simulated Google callback against the dummy token stub. */
const linkGoogleWithDriveScope = async (
	sessionCookie: string,
	scopes: string[] = [DRIVE_READONLY_SCOPE]
): Promise<Response> => {
	const linkResponse = await auth.handler(
		new Request('http://localhost:8787/api/auth/link-social', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: 'http://localhost:5173',
				cookie: sessionCookie
			},
			body: JSON.stringify({
				provider: 'google',
				scopes,
				additionalParams: { prompt: 'consent' },
				loginHint: OWNER_EMAIL,
				callbackURL: 'http://localhost:5173/app/account?linked=google',
				errorCallbackURL: 'http://localhost:5173/app/account'
			})
		})
	);
	expect(linkResponse.status).toBe(200);
	const { url } = (await linkResponse.json()) as { url: string };
	const state = new URL(url).searchParams.get('state');
	expect(state).toBeTruthy();
	const authorizationUrl = new URL(url);
	// The explicit consent action must carry the incremental Drive scope,
	// a consent prompt, and the login hint.
	expect(authorizationUrl.searchParams.get('access_type')).toBe('offline');
	expect(authorizationUrl.searchParams.get('prompt')).toBe('consent');
	expect(authorizationUrl.searchParams.get('login_hint')).toBe(OWNER_EMAIL);
	expect(authorizationUrl.searchParams.get('scope') ?? '').toContain(DRIVE_READONLY_SCOPE);

	const callbackResponse = await auth.handler(
		new Request(
			`http://localhost:8787/api/auth/callback/google?code=dummy-code&state=${encodeURIComponent(state!)}`,
			{
				headers: {
					cookie: mergeCookies(sessionCookie, cookieHeader(linkResponse)),
					origin: 'http://localhost:5173'
				}
			}
		)
	);
	return callbackResponse;
};

const googleRow = async (userId: string) =>
	db
		.prepare(
			`SELECT id, account_id, provider_id, user_id, access_token, refresh_token, id_token,
			        access_token_expires_at, refresh_token_expires_at, scope, password
			 FROM account WHERE user_id = ? AND provider_id = 'google'`
		)
		.bind(userId)
		.first<Record<string, unknown>>();

beforeAll(async () => {
	mf = new Miniflare({
		modules: [
			{
				type: 'ESModule',
				path: 'index.js',
				contents: 'export default { async fetch() { return new Response("ok"); } }'
			}
		],
		d1Databases: ['TEST_DB']
	});
	db = await mf.getD1Database('TEST_DB');
	for (const migration of MIGRATIONS) {
		await db.batch(migration.statements.map((stmt) => db.prepare(stmt)));
	}
	env = {
		DB: db,
		DTXFILE_BUCKET: {} as Env['DTXFILE_BUCKET'],
		RATE_LIMIT_API: {} as Env['RATE_LIMIT_API'],
		BETTER_AUTH_URL: 'http://localhost:8787',
		BETTER_AUTH_SECRET: 'integration-test-secret-0123456789abcdef0123456789',
		DTX_WEB_URL: 'http://localhost:5173',
		AUTH_COOKIE_PREFIX: 'dtx-local',
		GOOGLE_AUTH_CLIENT_ID: 'dummy-google-client-id',
		GOOGLE_AUTH_CLIENT_SECRET: 'dummy-google-client-secret',
		RATE_LIMIT_ENV: 'local',
		GRAPHIQL: 'true',
		CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
		PUBLIC_SIMFILE_BUCKET_URL: ''
	};
	auth = makeTestAuth();
	tokenResponse = {
		access_token: DUMMY_ACCESS,
		refresh_token: DUMMY_REFRESH,
		id_token: DUMMY_ID_TOKEN,
		token_type: 'Bearer',
		expires_in: 3600,
		scope: `openid email profile ${DRIVE_READONLY_SCOPE}`
	};
	vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
		const url =
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (url === 'https://oauth2.googleapis.com/token') {
			tokenEndpointCalls += 1;
			if (onTokenEndpoint) await onTokenEndpoint();
			return tokenStubError
				? new Response(JSON.stringify(tokenStubError.body), {
						status: tokenStubError.status
					})
				: Response.json(tokenResponse);
		}
		if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
			if (driveStubResponder) return driveStubResponder(url);
			const status =
				driveStatusQueue.length > 0 ? driveStatusQueue.shift()! : driveStub.status;
			return new Response(JSON.stringify(driveStub.body), { status });
		}
		throw new Error(`Unexpected fetch in dummy-provider test: ${url}`);
	});
});

afterAll(async () => {
	vi.unstubAllGlobals();
	await mf.dispose();
});

beforeEach(async () => {
	refreshCalls = [];
	driveStub = { status: 200, body: { files: [] } };
	tokenStubError = null;
	driveStatusQueue = [];
	tokenEndpointCalls = 0;
	driveStubResponder = null;
	onTokenEndpoint = null;
	onProviderRefresh = null;
	tokenResponse = {
		access_token: DUMMY_ACCESS,
		refresh_token: DUMMY_REFRESH,
		id_token: DUMMY_ID_TOKEN,
		token_type: 'Bearer',
		expires_in: 3600,
		scope: `openid email profile ${DRIVE_READONLY_SCOPE}`
	};
	await db.batch(
		['account', 'session', 'device_code', 'rate_limit', 'user', 'verification'].map((table) =>
			db.prepare(`DELETE FROM ${table}`)
		)
	);
	await seedUserWithPassword(OWNER_ID, OWNER_EMAIL);
	await seedUserWithPassword(OTHER_ID, 'other@example.com');
});

describe('parseStoredScopes', () => {
	it('splits comma- and space-separated stored scopes', () => {
		expect(parseStoredScopes(`openid,${DRIVE_READONLY_SCOPE} email`)).toEqual([
			'openid',
			DRIVE_READONLY_SCOPE,
			'email'
		]);
		expect(parseStoredScopes(null)).toEqual([]);
		expect(parseStoredScopes('')).toEqual([]);
	});
});

describe('findUnexpectedDriveScopes', () => {
	it('allows read-only and drive.file when consent is on, and no other Drive scope', () => {
		expect(findUnexpectedDriveScopes([DRIVE_READONLY_SCOPE], true)).toEqual([]);
		expect(findUnexpectedDriveScopes([DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE], true)).toEqual(
			[]
		);
		expect(findUnexpectedDriveScopes([DRIVE_FILE_SCOPE], true)).toEqual([]);
		expect(
			findUnexpectedDriveScopes(
				[DRIVE_READONLY_SCOPE, FULL_DRIVE_SCOPE, `${FULL_DRIVE_SCOPE}.appdata`],
				true
			)
		).toEqual([FULL_DRIVE_SCOPE, `${FULL_DRIVE_SCOPE}.appdata`]);
	});
	it('rejects every Drive scope while the consent gate is off', () => {
		expect(findUnexpectedDriveScopes([DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE], false)).toEqual([
			DRIVE_READONLY_SCOPE,
			DRIVE_FILE_SCOPE
		]);
	});
	it('accepts space/comma-joined strings and ignores non-Drive scopes', () => {
		expect(
			findUnexpectedDriveScopes(
				`openid email ${DRIVE_READONLY_SCOPE} ${FULL_DRIVE_SCOPE}`,
				true
			)
		).toEqual([FULL_DRIVE_SCOPE]);
		expect(findUnexpectedDriveScopes('openid,email,profile', false)).toEqual([]);
		expect(findUnexpectedDriveScopes(undefined, true)).toEqual([]);
		expect(findUnexpectedDriveScopes(null, false)).toEqual([]);
	});
});

describe('publishing permission', () => {
	const granted = `openid,${DRIVE_READONLY_SCOPE},${DRIVE_FILE_SCOPE}`;
	it('reports drive.file on a stored scope', () => {
		expect(hasDriveFileScope(granted)).toBe(true);
		expect(hasDriveFileScope(`openid,${DRIVE_READONLY_SCOPE}`)).toBe(false);
		expect(hasDriveFileScope(null)).toBe(false);
	});
	it.each([
		['both scopes and a refresh token', granted, 'ciphertext', true],
		['drive.file deselected', `openid,${DRIVE_READONLY_SCOPE}`, 'ciphertext', false],
		['read-only deselected', `openid,${DRIVE_FILE_SCOPE}`, 'ciphertext', false],
		['no refresh token', granted, null, false],
		['a broader Drive grant', `${granted},${FULL_DRIVE_SCOPE}`, 'ciphertext', false]
	])('publishing with %s', (_label, scope, refreshToken, allowed) => {
		expect(isPublishingAllowed({ scope, refreshToken })).toBe(allowed);
	});
});

describe('Task 0 dummy-provider OAuth slice (real D1 + adapter)', () => {
	it('stores access/refresh encrypted, idToken as pinned plaintext, and decrypts server-side', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		const callback = await linkGoogleWithDriveScope(cookie);
		expect(callback.status).toBe(302);
		expect(callback.headers.get('location')).toContain('/app/account?linked=google');

		const row = await googleRow(OWNER_ID);
		expect(row).not.toBeNull();
		// Stored access/refresh differ from dummy plaintext and are hex ciphertext.
		expect(row!.access_token).not.toBe(DUMMY_ACCESS);
		expect(row!.refresh_token).not.toBe(DUMMY_REFRESH);
		expect(String(row!.access_token)).toMatch(/^[0-9a-f]+$/);
		expect(String(row!.refresh_token)).toMatch(/^[0-9a-f]+$/);
		// 1.7.29 link-account writes idToken directly (not covered by the flag).
		expect(row!.id_token).toBe(DUMMY_ID_TOKEN);
		expect(String(row!.scope)).toContain(DRIVE_READONLY_SCOPE);

		// Trusted server call without session/headers decrypts the stored token.
		const tokens = await auth.api.getAccessToken({
			body: { accountId: String(row!.id), userId: OWNER_ID }
		});
		expect(tokens?.accessToken).toBe(DUMMY_ACCESS);

		// Owner isolation: another user cannot resolve this row.
		await expect(
			auth.api.getAccessToken({ body: { accountId: String(row!.id), userId: OTHER_ID } })
		).rejects.toThrow();

		// Sanitized probe agrees, and a wrong selected account stays setup-required.
		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
		});
		await expect(probeDriveGrant(env, OTHER_ID, String(row!.id))).resolves.toMatchObject({
			status: 'setup-required',
			hasGoogleAccount: false
		});
	});

	it('refresh without replacement preserves the encrypted refresh value verbatim', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const before = await googleRow(OWNER_ID);
		const encryptedRefresh = String(before!.refresh_token);

		// Force access-token expiry with no session involved.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, before!.id)
			.run();

		const tokens = await auth.api.getAccessToken({
			body: { accountId: String(before!.id), userId: OWNER_ID }
		});
		expect(tokens?.accessToken).toBe(DUMMY_ACCESS_2);
		// The provider was called with the decrypted dummy refresh token.
		expect(refreshCalls).toEqual([DUMMY_REFRESH]);

		const after = await googleRow(OWNER_ID);
		// No replacement refresh token in the provider response: the stored
		// encrypted value is preserved byte-for-byte.
		expect(after!.refresh_token).toBe(encryptedRefresh);
		expect(after!.access_token).not.toBe(before!.access_token);

		// Stored access token now decrypts to the refreshed dummy value.
		const again = await auth.api.getAccessToken({
			body: { accountId: String(before!.id), userId: OWNER_ID }
		});
		expect(again?.accessToken).toBe(DUMMY_ACCESS_2);
		expect(refreshCalls).toHaveLength(1);
	});

	it('blocks HTTP token routes while trusted server calls still work', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);

		for (const path of ['/get-access-token', '/refresh-token']) {
			const response = await auth.handler(
				new Request(`http://localhost:8787/api/auth${path}`, {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						origin: 'http://localhost:5173',
						cookie
					},
					body: JSON.stringify({ accountId: row!.id, userId: OWNER_ID })
				})
			);
			expect(response.status).toBe(404);
			const text = await response.text();
			expect(text).not.toContain(DUMMY_ACCESS);
			expect(text).not.toContain(DUMMY_REFRESH);
		}

		const tokens = await auth.api.getAccessToken({
			body: { accountId: String(row!.id), userId: OWNER_ID }
		});
		expect(tokens?.accessToken).toBe(DUMMY_ACCESS);
	});

	it('blocks /account-info without restoring cleared credentials via its refresh writer', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Expired access token: if /account-info were enabled, Better Auth
		// would run its unconditional refresh-persist writer here.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		const before = await googleRow(OWNER_ID);
		refreshCalls = [];

		const infoRequest = () =>
			new Request(
				`http://localhost:8787/api/auth/account-info?accountId=${row!.id}&userId=${OWNER_ID}`,
				{ headers: { origin: 'http://localhost:5173', cookie } }
			);

		const response = await auth.handler(infoRequest());
		expect(response.status).toBe(404);
		expect(refreshCalls).toEqual([]);
		const afterBlocked = await googleRow(OWNER_ID);
		expect(afterBlocked!.access_token).toBe(before!.access_token);
		expect(afterBlocked!.refresh_token).toBe(before!.refresh_token);
		expect(afterBlocked!.access_token_expires_at).toBe(before!.access_token_expires_at);

		// Cleared credentials must stay cleared: the route cannot restore them.
		await resetGoogleCredentials(db);
		const clearedResponse = await auth.handler(infoRequest());
		expect(clearedResponse.status).toBe(404);
		const cleared = await googleRow(OWNER_ID);
		expect(cleared!.access_token).toBeNull();
		expect(cleared!.refresh_token).toBeNull();
		expect(cleared!.scope).toBeNull();
		expect(refreshCalls).toEqual([]);
	});

	it('one-time reset nulls Google credentials, preserves identity/session/credential rows, and reconnect restores encryption', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const linked = await googleRow(OWNER_ID);
		const sessionCountBefore = await db
			.prepare('SELECT COUNT(*) AS cnt FROM session WHERE user_id = ?')
			.bind(OWNER_ID)
			.first<{ cnt: number }>();
		const credentialBefore = await db
			.prepare(
				"SELECT password FROM account WHERE user_id = ? AND provider_id = 'credential'"
			)
			.bind(OWNER_ID)
			.first<{ password: string }>();

		const result = await resetGoogleCredentials(db);
		expect(result.googleAccountRows).toBe(1);
		expect(result.rowsWithAnyCredentialRemaining).toBe(0);

		const reset = await googleRow(OWNER_ID);
		// Row identity and links preserved; every credential field nulled.
		expect(reset!.id).toBe(linked!.id);
		expect(reset!.account_id).toBe(GOOGLE_SUB);
		expect(reset!.user_id).toBe(OWNER_ID);
		for (const column of [
			'access_token',
			'refresh_token',
			'id_token',
			'access_token_expires_at',
			'refresh_token_expires_at',
			'scope'
		]) {
			expect(reset![column]).toBeNull();
		}

		// Users, sessions, and non-Google credential rows untouched.
		const user = await db
			.prepare('SELECT id, email FROM user WHERE id = ?')
			.bind(OWNER_ID)
			.first();
		expect(user).not.toBeNull();
		const sessionCountAfter = await db
			.prepare('SELECT COUNT(*) AS cnt FROM session WHERE user_id = ?')
			.bind(OWNER_ID)
			.first<{ cnt: number }>();
		expect(sessionCountAfter!.cnt).toBe(sessionCountBefore!.cnt);
		const credentialAfter = await db
			.prepare(
				"SELECT password FROM account WHERE user_id = ? AND provider_id = 'credential'"
			)
			.bind(OWNER_ID)
			.first<{ password: string }>();
		expect(credentialAfter!.password).toBe(credentialBefore!.password);

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasGoogleAccount: true,
			hasRefreshToken: false
		});

		// Reconnect: fresh consent restores an encrypted grant on the same row.
		tokenResponse = {
			access_token: DUMMY_ACCESS_3,
			refresh_token: DUMMY_REFRESH_3,
			id_token: DUMMY_ID_TOKEN,
			token_type: 'Bearer',
			expires_in: 3600,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE}`
		};
		const relinked = await linkGoogleWithDriveScope(cookie);
		expect(relinked.status).toBe(302);
		const after = await googleRow(OWNER_ID);
		expect(after!.id).toBe(linked!.id);
		expect(after!.access_token).not.toBe(DUMMY_ACCESS_3);
		expect(after!.refresh_token).not.toBe(DUMMY_REFRESH_3);
		const tokens = await auth.api.getAccessToken({
			body: { accountId: String(after!.id), userId: OWNER_ID }
		});
		expect(tokens?.accessToken).toBe(DUMMY_ACCESS_3);
	});

	it('classifies a revoked refresh grant as reconnect-required, not transient', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Force the refresh path, then make Google reject the refresh grant.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		tokenStubError = { status: 400, body: { error: 'invalid_grant' } };

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: false
		});
	});

	it('classifies a transient provider failure during refresh as unavailable', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		tokenStubError = { status: 500, body: { error: 'server_error' } };

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasGoogleAccount: true,
			hasUsableAccessToken: false
		});
	});

	it('rejects a refresh response returning a broader Drive scope without persisting', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		// Google explicitly returns a broader-than-read-only grant on
		// refresh: the minted token must be neither persisted nor used.
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			expires_in: 3600,
			scope: `openid ${DRIVE_READONLY_SCOPE} ${FULL_DRIVE_SCOPE}`
		};
		const before = await googleRow(OWNER_ID);
		const callsBeforeProbe = tokenEndpointCalls;

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasUsableAccessToken: false
		});
		// Exactly one refresh attempt reached Google's token endpoint.
		expect(tokenEndpointCalls).toBe(callsBeforeProbe + 1);
		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).toBe(before!.access_token);
		expect(after!.scope).toBe(before!.scope);
	});

	it('does not treat a stored scope with a broader Drive grant as ready', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Stored metadata claims read-only plus a broader Drive grant
		// (e.g. merged by an older callback): membership alone is not a
		// usable read-only grant.
		await db
			.prepare('UPDATE account SET scope = ? WHERE id = ?')
			.bind(`openid,${DRIVE_READONLY_SCOPE},${FULL_DRIVE_SCOPE}`, row!.id)
			.run();

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasDriveReadonlyScope: true,
			hasUsableAccessToken: false
		});
	});

	it('rejects a callback returning read-only plus a broader Drive scope without overwriting credentials', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const before = await googleRow(OWNER_ID);
		expect(before).not.toBeNull();

		// Dummy provider returns read-only plus a broader Drive scope
		// despite the read-only request: the effective-grant hook must
		// reject the callback before any credential overwrite.
		tokenResponse = {
			access_token: DUMMY_ACCESS_3,
			refresh_token: DUMMY_REFRESH_3,
			id_token: DUMMY_ID_TOKEN,
			token_type: 'Bearer',
			expires_in: 3600,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${FULL_DRIVE_SCOPE}`
		};
		const callback = await linkGoogleWithDriveScope(cookie);

		expect(callback.headers.get('location') ?? '').not.toContain('linked=google');
		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).toBe(before!.access_token);
		expect(after!.refresh_token).toBe(before!.refresh_token);
		expect(after!.scope).toBe(before!.scope);
	});

	it('stores a consent for both scopes and treats the grant as usable', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		tokenResponse = {
			...tokenResponse,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};

		const callback = await linkGoogleWithDriveScope(cookie, [
			DRIVE_READONLY_SCOPE,
			DRIVE_FILE_SCOPE
		]);

		expect(callback.headers.get('location') ?? '').toContain('linked=google');
		const row = await googleRow(OWNER_ID);
		expect(parseStoredScopes(row!.scope as string)).toEqual(
			expect.arrayContaining([DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE])
		);
		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'ready',
			hasUsableAccessToken: true
		});
	});

	it('keeps both scopes and the refresh token across a refresh', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		tokenResponse = {
			...tokenResponse,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};
		await linkGoogleWithDriveScope(cookie, [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE]);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE user_id = ?')
			.bind(Date.now() - 60_000, OWNER_ID)
			.run();
		const before = await googleRow(OWNER_ID);
		// Google returns the granted set on refresh, without a new refresh token.
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			expires_in: 3600,
			scope: `openid ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({ status: 'ready' });

		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).not.toBe(before!.access_token);
		expect(after!.refresh_token).toBe(before!.refresh_token);
		expect(after!.scope).toBe(before!.scope);
		expect(hasDriveFileScope(after!.scope as string)).toBe(true);
	});

	it('persists a narrower scope list from a refresh and drops the Drive scopes it no longer names', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		tokenResponse = {
			...tokenResponse,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};
		await linkGoogleWithDriveScope(cookie, [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE]);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE user_id = ?')
			.bind(Date.now() - 60_000, OWNER_ID)
			.run();
		const before = await googleRow(OWNER_ID);
		// Google now grants only read-only: drive.file is no longer part of the grant.
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			expires_in: 3600,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE}`
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({ status: 'ready' });

		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).not.toBe(before!.access_token);
		expect(after!.refresh_token).toBe(before!.refresh_token);
		expect(parseStoredScopes(after!.scope as string)).toEqual([
			'openid',
			'email',
			'profile',
			DRIVE_READONLY_SCOPE
		]);
		expect(hasDriveFileScope(after!.scope as string)).toBe(false);
	});

	it('keeps the stored scope list when a refresh response omits scope', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		tokenResponse = {
			...tokenResponse,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};
		await linkGoogleWithDriveScope(cookie, [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE]);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE user_id = ?')
			.bind(Date.now() - 60_000, OWNER_ID)
			.run();
		const before = await googleRow(OWNER_ID);
		tokenResponse = { access_token: DUMMY_ACCESS_2, expires_in: 3600 };

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({ status: 'ready' });

		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).not.toBe(before!.access_token);
		expect(after!.scope).toBe(before!.scope);
	});

	it('requires reconnect when a refresh no longer grants drive.readonly', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		tokenResponse = {
			...tokenResponse,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};
		await linkGoogleWithDriveScope(cookie, [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE]);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE user_id = ?')
			.bind(Date.now() - 60_000, OWNER_ID)
			.run();
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			expires_in: 3600,
			scope: `openid email profile ${DRIVE_FILE_SCOPE}`
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasDriveReadonlyScope: false,
			hasUsableAccessToken: false
		});
		const after = await googleRow(OWNER_ID);
		expect(parseStoredScopes(after!.scope as string)).not.toContain(DRIVE_READONLY_SCOPE);
	});

	it('reports drive.readonly as lost when the refresh after a 401 drops it', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		tokenResponse = {
			...tokenResponse,
			scope: `openid email profile ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`
		};
		await linkGoogleWithDriveScope(cookie, [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE]);
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			expires_in: 3600,
			scope: `openid email profile ${DRIVE_FILE_SCOPE}`
		};
		driveStatusQueue = [401];

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasDriveReadonlyScope: false
		});
	});

	it('rejects returned Drive scopes at the callback while the consent gate is off', async () => {
		const previousAuth = auth;
		auth = makeTestAuth(false);
		try {
			const cookie = await signIn(OWNER_EMAIL);
			// Default dummy token response carries drive.readonly; with
			// the gate off even that is unexpected at the callback.
			const callback = await linkGoogleWithDriveScope(cookie);
			expect(callback.headers.get('location') ?? '').not.toContain('linked=google');
			expect(await googleRow(OWNER_ID)).toBeNull();
		} finally {
			auth = previousAuth;
		}
	});

	it('does not call a cached token ready when the live Drive request is rejected', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);

		// 401 on cached token, refresh succeeds, refreshed token also 401:
		// transient (unavailable), not a revoked grant.
		driveStub = { status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } };
		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasUsableAccessToken: false
		});

		driveStub = {
			status: 403,
			body: { error: { code: 403, errors: [{ reason: 'insufficientFilePermissions' }] } }
		};
		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasUsableAccessToken: false
		});

		driveStub = { status: 500, body: { error: { code: 500, message: 'backendError' } } };
		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasUsableAccessToken: false
		});
	});

	it('refuses a direct Drive-scope link-social request at the Worker boundary while gated off', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		const execCtx = {
			waitUntil: vi.fn((promise: Promise<unknown>) => promise),
			passThroughOnException: vi.fn()
		} as unknown as ExecutionContext;
		const driveLinkRequest = () =>
			new Request('http://localhost:8787/api/auth/link-social', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin: 'http://localhost:5173',
					cookie
				},
				body: JSON.stringify({
					provider: 'google',
					scopes: [DRIVE_READONLY_SCOPE],
					additionalParams: { prompt: 'consent' },
					callbackURL: 'http://localhost:5173/app/account?linked=google',
					errorCallbackURL: 'http://localhost:5173/app/account'
				})
			});

		// Gate off (default env has no DRIVE_BACKUP_CONSENT_ENABLED): refused
		// before Better Auth, and no Google account row is created.
		const refused = await worker.fetch(driveLinkRequest(), env, execCtx);
		expect(refused.status).toBe(403);
		expect(await googleRow(OWNER_ID)).toBeNull();

		// Gate explicitly on: the same request reaches Better Auth.
		const enabledEnv = { ...env, DRIVE_BACKUP_CONSENT_ENABLED: 'true' as const };
		const allowed = await worker.fetch(driveLinkRequest(), enabledEnv, execCtx);
		expect(allowed.status).toBe(200);
		const { url } = (await allowed.json()) as { url: string };
		expect(new URL(url).searchParams.get('scope') ?? '').toContain(DRIVE_READONLY_SCOPE);
	});

	it('retries once with a refreshed token after Drive rejects the cached access token (401)', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		// Cached access token is unexpired, so BA returns it without refresh;
		// Drive rejects it once (401), then accepts the refreshed token.
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		driveStatusQueue = [401];
		const callsBefore = tokenEndpointCalls;

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'ready',
			hasUsableAccessToken: true
		});
		expect(tokenEndpointCalls).toBeGreaterThan(callsBefore);

		// The refreshed token was persisted encrypted and is now served by BA.
		const row = await googleRow(OWNER_ID);
		expect(row!.access_token).not.toBe(DUMMY_ACCESS_2);
		const tokens = await auth.api.getAccessToken({
			body: { accountId: String(row!.id), userId: OWNER_ID }
		});
		expect(tokens?.accessToken).toBe(DUMMY_ACCESS_2);
	});

	it('requires reconnect when Drive 401s and the refresh grant is rejected', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		driveStub = { status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } };
		tokenStubError = { status: 400, body: { error: 'invalid_grant' } };

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasUsableAccessToken: false
		});
	});

	it('refuses a joined-string Drive scope at the Worker boundary while gated off', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		const execCtx = {
			waitUntil: vi.fn((promise: Promise<unknown>) => promise),
			passThroughOnException: vi.fn()
		} as unknown as ExecutionContext;
		const response = await worker.fetch(
			new Request('http://localhost:8787/api/auth/link-social', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin: 'http://localhost:5173',
					cookie
				},
				body: JSON.stringify({
					provider: 'google',
					scopes: [`openid ${DRIVE_READONLY_SCOPE}`],
					callbackURL: 'http://localhost:5173/app/account?linked=google',
					errorCallbackURL: 'http://localhost:5173/app/account'
				})
			}),
			env,
			execCtx
		);
		expect(response.status).toBe(403);
		expect(await googleRow(OWNER_ID)).toBeNull();
	});

	it('does not persist a refresh that lands after a concurrent credential reset', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		// Cached token passes resolution but Drive 401s once (queue), so the
		// probe takes the direct-refresh retry path...
		driveStatusQueue = [401];
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		// ...and a reset lands between refresh-token selection and persist.
		onTokenEndpoint = async () => {
			await resetGoogleCredentials(db);
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasUsableAccessToken: false
		});
		// The stale refresh must not restore any credential values.
		const row = await googleRow(OWNER_ID);
		expect(row!.access_token).toBeNull();
		expect(row!.refresh_token).toBeNull();
	});

	it('does not restore credentials when a reset lands during the expired-token refresh', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Expired access token: resolution must not take BA's unconditional
		// refresh-persist path, and the conditional direct refresh must not
		// restore the reset credentials.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		onTokenEndpoint = async () => {
			await resetGoogleCredentials(db);
		};
		onProviderRefresh = async () => {
			await resetGoogleCredentials(db);
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasUsableAccessToken: false
		});
		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).toBeNull();
		expect(after!.refresh_token).toBeNull();
		expect(after!.scope).toBeNull();
	});

	it('does not overwrite newer grant state when a reconnect retaining the refresh token lands mid-refresh', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		const keptRefreshCiphertext = String(row!.refresh_token);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		// Reconnect lands while the refresh is in flight: same refresh
		// ciphertext, but changed access/scope/expiry grant state.
		onTokenEndpoint = async () => {
			await db
				.prepare(
					`UPDATE account SET access_token = ?, id_token = ?,
					        access_token_expires_at = ?, refresh_token_expires_at = ?
					 WHERE id = ? AND refresh_token = ?`
				)
				.bind(
					'reconnected-access-ciphertext',
					'reconnected-id-token',
					Date.now() + 3_600_000,
					Date.now() + 7_200_000,
					row!.id,
					keptRefreshCiphertext
				)
				.run();
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasUsableAccessToken: false
		});
		const after = await googleRow(OWNER_ID);
		// The stale refresh overwrote nothing and reported nothing ready.
		expect(after!.access_token).toBe('reconnected-access-ciphertext');
		expect(after!.refresh_token).toBe(keptRefreshCiphertext);
		expect(after!.id_token).toBe('reconnected-id-token');
	});

	it('reuses the winner token when a concurrent refresh of the same grant persists first', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Expired access token: resolution takes the direct-refresh path.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		// A concurrent refresh of the same grant (e.g. discovery racing
		// SongDetails on relaunch) persists its token while this call's
		// refresh is in flight: same refresh ciphertext/scope/id-token,
		// new access ciphertext + expiry. This call's conditional update
		// must miss, then reuse the winner's token instead of dropping a
		// valid grant as transient.
		const tokenCtx = {
			options: { account: { encryptOAuthTokens: true } },
			secretConfig: env.BETTER_AUTH_SECRET
		} as unknown as Parameters<typeof setTokenUtil>[1];
		const winnerCiphertext = await setTokenUtil(DUMMY_ACCESS_3, tokenCtx);
		onTokenEndpoint = async () => {
			await db
				.prepare(
					'UPDATE account SET access_token = ?, access_token_expires_at = ? WHERE id = ?'
				)
				.bind(winnerCiphertext, Date.now() + 3_600_000, row!.id)
				.run();
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'ready',
			hasUsableAccessToken: true
		});
		// The loser's minted token was not persisted over the winner's.
		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).toBe(winnerCiphertext);
	});

	it('the Task 0 debug probe endpoint is removed in favor of the real GraphQL operations', async () => {
		const execCtx = {
			waitUntil: vi.fn((promise: Promise<unknown>) => promise),
			passThroughOnException: vi.fn()
		} as unknown as ExecutionContext;
		const response = await worker.fetch(
			new Request('http://localhost:8787/drive-backup/probe?listFolderId=root-folder'),
			env,
			execCtx
		);
		expect(response.status).toBe(404);
	});

	it('does not restore credentials when a reset lands during refresh of a token 4s from expiry', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Inside BA's five-second expiry window at check time: resolution
		// must take the conditional direct refresh (never BA's writing
		// getAccessToken), so a reset landing mid-refresh cannot be
		// restored by a later unconditional persist.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() + 4_000, row!.id)
			.run();
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		onTokenEndpoint = async () => {
			await resetGoogleCredentials(db);
		};
		onProviderRefresh = async () => {
			await resetGoogleCredentials(db);
		};

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'unavailable',
			hasUsableAccessToken: false
		});
		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).toBeNull();
		expect(after!.refresh_token).toBeNull();
		expect(after!.scope).toBeNull();
		// BA's provider refresh (its writing getAccessToken path) unused.
		expect(refreshCalls).toEqual([]);
	});

	it('persists a second refresh after an initial expired-token refresh when Drive 401s the first refreshed token', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		// Expired token: resolution refreshes once and persists; Drive
		// then 401s that first refreshed token, so the retry must refresh
		// again guarded by the just-persisted snapshot (not the original).
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		let refreshAttempt = 0;
		onTokenEndpoint = async () => {
			refreshAttempt += 1;
			tokenResponse = {
				access_token: refreshAttempt === 1 ? DUMMY_ACCESS_2 : DUMMY_ACCESS_3,
				token_type: 'Bearer',
				expires_in: 3600
			};
		};
		driveStatusQueue = [401];

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'ready',
			hasUsableAccessToken: true
		});
		expect(refreshAttempt).toBe(2);
		expect(refreshCalls).toEqual([]);

		// The second refresh persisted: BA now serves the second token.
		const after = await googleRow(OWNER_ID);
		expect(after!.access_token).not.toBe(DUMMY_ACCESS_3);
		const tokens = await auth.api.getAccessToken({
			body: { accountId: String(after!.id), userId: OWNER_ID }
		});
		expect(tokens?.accessToken).toBe(DUMMY_ACCESS_3);
	});

	it('requires reconnect when the retry refresh after an initial refresh is rejected', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, row!.id)
			.run();
		tokenResponse = {
			access_token: DUMMY_ACCESS_2,
			token_type: 'Bearer',
			expires_in: 3600
		};
		let refreshAttempt = 0;
		onTokenEndpoint = async () => {
			refreshAttempt += 1;
			if (refreshAttempt === 2) {
				tokenStubError = { status: 400, body: { error: 'invalid_grant' } };
			}
		};
		driveStatusQueue = [401];

		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toMatchObject({
			status: 'reconnect-required',
			hasUsableAccessToken: false
		});
		expect(refreshAttempt).toBe(2);
	});

	it('reports setup-required before any Google link exists', async () => {
		await expect(probeDriveGrant(env, OWNER_ID)).resolves.toEqual({
			status: 'setup-required',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false
		});
	});
});

describe('runWithDriveToken minimum token lifetime (real D1)', () => {
	const readAccessToken = (minTokenLifetimeMs?: number) =>
		runWithDriveToken(
			env,
			OWNER_ID,
			undefined,
			{},
			async (accessToken) => ({ kind: 'ok', value: accessToken }),
			minTokenLifetimeMs === undefined ? {} : { minTokenLifetimeMs }
		);

	/** Links the owner, then sets the cached token to expire `msFromNow` ahead. */
	const linkWithTokenExpiringIn = async (msFromNow: number): Promise<void> => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const row = await googleRow(OWNER_ID);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() + msFromNow, row!.id)
			.run();
		tokenResponse = { access_token: DUMMY_ACCESS_2, token_type: 'Bearer', expires_in: 3600 };
	};

	it('refreshes a cached token that expires inside the requested lifetime', async () => {
		await linkWithTokenExpiringIn(60_000);
		const callsBefore = tokenEndpointCalls;

		await expect(readAccessToken(5 * 60_000)).resolves.toEqual({
			kind: 'ok',
			value: DUMMY_ACCESS_2,
			grantSnapshot: expect.objectContaining({ userId: OWNER_ID })
		});
		expect(tokenEndpointCalls).toBe(callsBefore + 1);
	});

	it('keeps a cached token that outlives the requested lifetime without a refresh', async () => {
		await linkWithTokenExpiringIn(30 * 60_000);
		const callsBefore = tokenEndpointCalls;

		await expect(readAccessToken(5 * 60_000)).resolves.toMatchObject({
			kind: 'ok',
			value: DUMMY_ACCESS
		});
		expect(tokenEndpointCalls).toBe(callsBefore);
	});

	it('keeps the built-in five-second margin when no lifetime is requested', async () => {
		await linkWithTokenExpiringIn(60_000);
		const callsBefore = tokenEndpointCalls;

		await expect(readAccessToken()).resolves.toMatchObject({
			kind: 'ok',
			value: DUMMY_ACCESS
		});
		expect(tokenEndpointCalls).toBe(callsBefore);
	});

	it('never lowers the five-second margin for a smaller requested lifetime', async () => {
		await linkWithTokenExpiringIn(4_000);
		const callsBefore = tokenEndpointCalls;

		await expect(readAccessToken(1_000)).resolves.toMatchObject({
			kind: 'ok',
			value: DUMMY_ACCESS_2
		});
		expect(tokenEndpointCalls).toBe(callsBefore + 1);
	});
});
