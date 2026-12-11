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
import { hashPassword } from 'better-auth/crypto';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { drizzle } from 'drizzle-orm/d1';
import * as authSchema from './schema';
import { createAuthOptions } from './options';
import { DRIVE_READONLY_SCOPE, parseStoredScopes, probeDriveGrant } from './driveToken';
import { routeDriveBackupProbe } from '../rest/driveBackupProbe';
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

const makeTestAuth = () => {
	const options = createAuthOptions({
		baseURL: 'http://localhost:8787',
		secret: env.BETTER_AUTH_SECRET,
		webURL: 'http://localhost:5173',
		cookiePrefix: 'dtx-local',
		googleClientId: 'dummy-google-client-id',
		googleClientSecret: 'dummy-google-client-secret'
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
const linkGoogleWithDriveScope = async (sessionCookie: string): Promise<Response> => {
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
				scopes: [DRIVE_READONLY_SCOPE],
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
		PUBLIC_ENABLE_BLOG_DOWNLOAD: 'false',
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

	it('owner-only probe route returns sanitized status and rejects anonymous calls', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);

		const anonymous = await routeDriveBackupProbe(
			new Request('http://localhost:8787/drive-backup/probe'),
			env
		);
		expect(anonymous.status).toBe(401);

		const response = await routeDriveBackupProbe(
			new Request('http://localhost:8787/drive-backup/probe', { headers: { cookie } }),
			env
		);
		expect(response.status).toBe(200);
		const body = await response.text();
		expect(JSON.parse(body)).toMatchObject({ status: 'ready', hasUsableAccessToken: true });
		expect(body).not.toContain(DUMMY_ACCESS);
		expect(body).not.toContain(DUMMY_REFRESH);
		expect(body).not.toContain(DUMMY_ID_TOKEN);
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

	it('probe route exercises bounded paged listing and small read through the trusted token path', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		// Debug list/read operations require the explicitly enabled gate.
		const enabledEnv = { ...env, DRIVE_BACKUP_DEBUG_ENABLED: 'true' as const };
		const probeRequest = (query: string) =>
			new Request(`http://localhost:8787/drive-backup/probe?${query}`, {
				headers: { cookie }
			});

		// Paged listing across two pages.
		driveStubResponder = (url) => {
			const pageToken = new URL(url).searchParams.get('pageToken');
			if (!pageToken) {
				return Response.json({
					files: [
						{
							id: 'f1',
							name: 'One',
							mimeType: 'application/vnd.google-apps.folder',
							trashed: false
						}
					],
					nextPageToken: 'page-2'
				});
			}
			return Response.json({
				files: [
					{
						id: 'f2',
						name: 'Two',
						mimeType: 'application/vnd.google-apps.folder',
						trashed: false
					}
				]
			});
		};
		const listed = await routeDriveBackupProbe(
			probeRequest('listFolderId=root-folder'),
			enabledEnv
		);
		expect(listed.status).toBe(200);
		const listedBody = await listed.text();
		const listedJson = JSON.parse(listedBody) as {
			result: string;
			files: { id: string }[];
		};
		expect(listedJson.result).toBe('ok');
		expect(listedJson.files.map((f) => f.id)).toEqual(['f1', 'f2']);
		expect(listedBody).not.toContain(DUMMY_ACCESS);
		expect(listedBody).not.toContain(DUMMY_REFRESH);

		// Page cap exceeded with a pending token: unavailable, never partial ok.
		const capped = await routeDriveBackupProbe(
			probeRequest('listFolderId=root-folder&maxPages=1'),
			enabledEnv
		);
		expect(((await capped.json()) as { result: string }).result).toBe('unavailable');

		// Small file read.
		driveStubResponder = (url) =>
			url.includes('alt=media') ? new Response('chart-bytes') : Response.json({ files: [] });
		const read = await routeDriveBackupProbe(probeRequest('readFileId=file-1'), enabledEnv);
		expect(read.status).toBe(200);
		const readJson = (await read.json()) as { result: string; text: string };
		expect(readJson).toMatchObject({ result: 'ok', text: 'chart-bytes' });
	});

	it('probe route classifications: 401+revoked refresh reconnects, 403 reconnects, 500 unavailable', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const enabledEnv = { ...env, DRIVE_BACKUP_DEBUG_ENABLED: 'true' as const };
		const listRequest = () =>
			new Request('http://localhost:8787/drive-backup/probe?listFolderId=root-folder', {
				headers: { cookie }
			});

		driveStub = {
			status: 403,
			body: { error: { code: 403, errors: [{ reason: 'insufficientFilePermissions' }] } }
		};
		let response = await routeDriveBackupProbe(listRequest(), enabledEnv);
		expect(((await response.json()) as { result: string }).result).toBe('reconnect-required');

		driveStub = { status: 500, body: { error: { code: 500, message: 'backendError' } } };
		response = await routeDriveBackupProbe(listRequest(), enabledEnv);
		expect(((await response.json()) as { result: string }).result).toBe('unavailable');

		driveStub = { status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } };
		tokenStubError = { status: 400, body: { error: 'invalid_grant' } };
		response = await routeDriveBackupProbe(listRequest(), enabledEnv);
		expect(((await response.json()) as { result: string }).result).toBe('reconnect-required');
	});

	it('refuses probe list/read debug operations while the gate is off, plain probe unaffected', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);

		for (const query of ['listFolderId=root-folder', 'readFileId=file-1']) {
			const response = await routeDriveBackupProbe(
				new Request(`http://localhost:8787/drive-backup/probe?${query}`, {
					headers: { cookie }
				}),
				env
			);
			expect(response.status).toBe(403);
		}

		// Consent enabled alone does NOT enable debug operations: the
		// separate debug flag is still required.
		const consentOnlyEnv = { ...env, DRIVE_BACKUP_CONSENT_ENABLED: 'true' as const };
		for (const query of ['listFolderId=root-folder', 'readFileId=file-1']) {
			const response = await routeDriveBackupProbe(
				new Request(`http://localhost:8787/drive-backup/probe?${query}`, {
					headers: { cookie }
				}),
				consentOnlyEnv
			);
			expect(response.status).toBe(403);
		}

		// Plain status probe stays as-is while gated off.
		const plain = await routeDriveBackupProbe(
			new Request('http://localhost:8787/drive-backup/probe', { headers: { cookie } }),
			env
		);
		expect(plain.status).toBe(200);
		expect(((await plain.json()) as { status: string }).status).toBe('ready');
	});

	it('probe read reports too-large for an oversized file via the bounded stream', async () => {
		const cookie = await signIn(OWNER_EMAIL);
		await linkGoogleWithDriveScope(cookie);
		const enabledEnv = { ...env, DRIVE_BACKUP_DEBUG_ENABLED: 'true' as const };
		const chunk = new TextEncoder().encode('x'.repeat(1024));
		driveStubResponder = (url) => {
			if (!url.includes('alt=media')) return Response.json({ files: [] });
			let sent = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent >= 80) {
						controller.close();
						return;
					}
					sent += 1;
					controller.enqueue(chunk);
				}
			});
			return new Response(body);
		};

		const response = await routeDriveBackupProbe(
			new Request('http://localhost:8787/drive-backup/probe?readFileId=big-file', {
				headers: { cookie }
			}),
			enabledEnv
		);
		expect(response.status).toBe(200);
		expect(((await response.json()) as { result: string }).result).toBe('too-large');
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
