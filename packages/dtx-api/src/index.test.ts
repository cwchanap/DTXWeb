import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker from './index';
import type { Env } from './env';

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

vi.mock('./lib/workerLogger', () => ({
	workerLogger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn()
	}
}));

vi.mock('./lib/zipBuilder', () => ({
	createZipSources: vi.fn(() => [{ key: '123/a.dtx', size: 1, prefix: '', name: 'a.dtx' }]),
	validateZipSources: vi.fn(async () => {}),
	buildZipStream: vi.fn(() => new ReadableStream())
}));

vi.mock('./lib/r2Files', async () => {
	const actual = await vi.importActual<typeof import('./lib/r2Files')>('./lib/r2Files');
	return {
		...actual,
		listAllR2Objects: vi.fn(async () => [])
	};
});

vi.mock('./lib/rateLimiter', () => ({
	getClientIp: vi.fn(() => null),
	tryConsumeRateLimit: vi.fn(async () => ({ allowed: true }))
}));

vi.mock('./db/queries', () => ({
	getSimfileOwner: vi.fn(async () => ({ userId: 'u1', isPublished: 1 as const })),
	createSimfile: vi.fn(),
	createDtxFiles: vi.fn(),
	deleteSimfile: vi.fn(),
	getChartVisibilityBatch: vi.fn(),
	upsertChartScoreAndReplaceScores: vi.fn(),
	getUserProfile: vi.fn(),
	upsertUserProfile: vi.fn(),
	getSimfile: vi.fn(),
	getNextDisplayId: vi.fn(),
	listSimfiles: vi.fn(),
	listUserScoredSimfiles: vi.fn(),
	searchSimfiles: vi.fn(),
	updateSimfile: vi.fn(),
	updateSimfileDriveFile: vi.fn(),
	getUserChartScore: vi.fn(),
	listUserChartScores: vi.fn()
}));

vi.mock('./auth/session', () => ({ resolveAuthSession: vi.fn() }));
vi.mock('./auth/auth', () => ({ createAuth: vi.fn() }));

const { resolveAuthSession } = await import('./auth/session');
const { createAuth } = await import('./auth/auth');
const authSessionMocks = {
	resolveAuthSession: resolveAuthSession as ReturnType<typeof vi.fn>
};
const authMocks = {
	createAuth: createAuth as ReturnType<typeof vi.fn>,
	handler: vi.fn()
};

vi.mock('./services/uploads', () => ({
	uploadSimfileFile: vi.fn(async () => ({
		response: new Response(JSON.stringify({ ok: true }), { status: 200 })
	})),
	purgeCacheForFile: vi.fn(async () => true)
}));

vi.mock('./services/bgmM4aWorkflowTrigger', () => ({
	triggerBgmM4aWorkflow: vi.fn(async () => 'disabled')
}));

const makeEnv = (overrides: Partial<Env> = {}): Env => ({
	DB: {} as Env['DB'],
	DTXFILE_BUCKET: {} as Env['DTXFILE_BUCKET'],
	RATE_LIMIT_API: {} as Env['RATE_LIMIT_API'],
	BETTER_AUTH_URL: 'https://api.test',
	BETTER_AUTH_SECRET: 'test-secret',
	DTX_WEB_URL: 'http://localhost:5173',
	AUTH_COOKIE_PREFIX: 'dtx-test',
	GOOGLE_AUTH_CLIENT_ID: 'google-client-id',
	GOOGLE_AUTH_CLIENT_SECRET: 'google-client-secret',
	RATE_LIMIT_ENV: 'local',
	GRAPHIQL: 'true',
	CORS_ALLOWED_ORIGINS: 'https://pre-prod.dtx.hapadona.com,http://localhost:5173',
	PUBLIC_ENABLE_BLOG_DOWNLOAD: 'false',
	PUBLIC_SIMFILE_BUCKET_URL: '',
	...overrides
});

const makeExecutionCtx = (): ExecutionContext =>
	({
		waitUntil: vi.fn((p) => p),
		passThroughOnException: vi.fn()
	}) as unknown as ExecutionContext;

beforeEach(() => {
	vi.clearAllMocks();
	authMocks.createAuth.mockReturnValue({ handler: authMocks.handler });
	authSessionMocks.resolveAuthSession.mockResolvedValue(null);
});

describe('worker fetch router', () => {
	it('routes GET /api/auth/* through the request-scoped Better Auth handler', async () => {
		const env = makeEnv();
		authMocks.handler.mockResolvedValue(new Response('better-auth GET'));
		const request = new Request('https://api.test/api/auth/get-session', {
			method: 'GET',
			headers: { Origin: 'http://localhost:5173' }
		});

		const response = await worker.fetch(request, env, makeExecutionCtx());

		expect(response.status).toBe(200);
		expect(await response.text()).toBe('better-auth GET');
		expect(authMocks.createAuth).toHaveBeenCalledWith(env);
		expect(authMocks.handler).toHaveBeenCalledWith(request);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
	});

	it('routes POST /api/auth/* through the request-scoped Better Auth handler', async () => {
		const env = makeEnv();
		authMocks.handler.mockResolvedValue(new Response('better-auth POST', { status: 201 }));
		const request = new Request('https://api.test/api/auth/sign-in/email', {
			method: 'POST',
			headers: {
				Origin: 'http://localhost:5173',
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({ email: 'user@example.com' })
		});

		const response = await worker.fetch(request, env, makeExecutionCtx());

		expect(response.status).toBe(201);
		expect(await response.text()).toBe('better-auth POST');
		expect(authMocks.createAuth).toHaveBeenCalledWith(env);
		expect(authMocks.handler).toHaveBeenCalledWith(request);
	});

	it('refuses direct Drive-scope link-social requests while the server gate is off', async () => {
		const request = new Request('https://api.test/api/auth/link-social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly']
			})
		});

		const response = await worker.fetch(request, makeEnv(), makeExecutionCtx());

		expect(response.status).toBe(403);
		expect(authMocks.handler).not.toHaveBeenCalled();
	});

	it('refuses direct Drive-scope sign-in/social requests while the server gate is off', async () => {
		const request = new Request('https://api.test/api/auth/sign-in/social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly']
			})
		});

		const response = await worker.fetch(request, makeEnv(), makeExecutionCtx());

		expect(response.status).toBe(403);
		expect(authMocks.handler).not.toHaveBeenCalled();
	});

	it('passes identity-only link-social requests while the server gate is off', async () => {
		authMocks.handler.mockResolvedValue(new Response('better-auth POST', { status: 201 }));
		const request = new Request('https://api.test/api/auth/link-social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({ provider: 'google' })
		});

		const response = await worker.fetch(request, makeEnv(), makeExecutionCtx());

		expect(response.status).toBe(201);
		expect(authMocks.handler).toHaveBeenCalled();
	});

	it.each(['/api/auth/link-social', '/api/auth/sign-in/social'])(
		'refuses include_granted_scopes overrides on %s even without Drive scopes',
		async (path) => {
			const request = new Request(`https://api.test${path}`, {
				method: 'POST',
				headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					provider: 'google',
					additionalParams: { include_granted_scopes: 'true' }
				})
			});

			const response = await worker.fetch(
				request,
				makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
				makeExecutionCtx()
			);

			expect(response.status).toBe(403);
			expect(authMocks.handler).not.toHaveBeenCalled();
		}
	);

	it('refuses include_granted_scopes on a Drive-scope link while the gate is on', async () => {
		const request = new Request('https://api.test/api/auth/link-social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly'],
				additionalParams: { include_granted_scopes: 'true' }
			})
		});

		const response = await worker.fetch(
			request,
			makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(403);
		expect(authMocks.handler).not.toHaveBeenCalled();
	});

	it.each(['/api/auth/link-social', '/api/auth/sign-in/social'])(
		'refuses direct ID-token credential linking on %s without scopes',
		async (path) => {
			const request = new Request(`https://api.test${path}`, {
				method: 'POST',
				headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
				body: JSON.stringify({
					provider: 'google',
					idToken: { token: 'id-token', accessToken: 'supplied-access-secret' }
				})
			});

			const response = await worker.fetch(request, makeEnv(), makeExecutionCtx());

			expect(response.status).toBe(403);
			expect(authMocks.handler).not.toHaveBeenCalled();
			// Supplied credentials are never echoed back.
			expect(await response.text()).not.toContain('supplied-access-secret');
		}
	);

	it('allows Drive-scope requests only when the server gate is explicitly enabled', async () => {
		authMocks.handler.mockResolvedValue(new Response('better-auth POST', { status: 201 }));
		const request = new Request('https://api.test/api/auth/link-social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly']
			})
		});

		const response = await worker.fetch(
			request,
			makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(201);
		expect(authMocks.handler).toHaveBeenCalled();
	});

	it('refuses Drive-scope sign-in requests even while the server gate is on', async () => {
		const request = new Request('https://api.test/api/auth/sign-in/social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly']
			})
		});

		const response = await worker.fetch(
			request,
			makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(403);
		expect(authMocks.handler).not.toHaveBeenCalled();
	});

	it.each([
		['broader drive.file scope', ['https://www.googleapis.com/auth/drive.file']],
		['full drive scope', ['https://www.googleapis.com/auth/drive']],
		[
			'readonly smuggled with a broader scope',
			[
				'openid https://www.googleapis.com/auth/drive.readonly',
				'https://www.googleapis.com/auth/drive.file'
			]
		]
	])('refuses link-social with a %s while the gate is on', async (_label, scopes) => {
		const request = new Request('https://api.test/api/auth/link-social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({ provider: 'google', scopes })
		});

		const response = await worker.fetch(
			request,
			makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(403);
		expect(authMocks.handler).not.toHaveBeenCalled();
	});

	it('passes identity-only sign-in requests while the server gate is on', async () => {
		authMocks.handler.mockResolvedValue(new Response('better-auth POST', { status: 201 }));
		const request = new Request('https://api.test/api/auth/sign-in/social', {
			method: 'POST',
			headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
			body: JSON.stringify({ provider: 'google' })
		});

		const response = await worker.fetch(
			request,
			makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(201);
		expect(authMocks.handler).toHaveBeenCalled();
	});

	it('does not expose the removed Task 0 debug probe endpoint at the router', async () => {
		// The REST probe (including its list/read debug operations) was
		// consolidated into the owner-only GraphQL Drive backup operations
		// in Task 1; the old path is gone in every environment.
		for (const suffix of ['', '?listFolderId=root-folder', '?readFileId=file-1']) {
			const response = await worker.fetch(
				new Request(`https://api.test/drive-backup/probe${suffix}`, {
					method: 'GET',
					headers: { Origin: 'http://localhost:5173' }
				}),
				makeEnv({ DRIVE_BACKUP_CONSENT_ENABLED: 'true' }),
				makeExecutionCtx()
			);
			expect(response.status).toBe(404);
		}
	});

	it('keeps unrelated GraphQL routing outside Better Auth', async () => {
		const response = await worker.fetch(
			new Request('https://api.test/graphql', {
				method: 'GET',
				headers: { accept: 'text/html', Origin: 'http://localhost:5173' }
			}),
			makeEnv({ GRAPHIQL: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(200);
		expect(authMocks.createAuth).not.toHaveBeenCalled();
	});

	it('returns a CORS preflight response for allow-listed origins', async () => {
		const response = await worker.fetch(
			new Request('https://api.test/graphql', {
				method: 'OPTIONS',
				headers: { Origin: 'http://localhost:5173' }
			}),
			makeEnv(),
			makeExecutionCtx()
		);

		expect(response.status).toBe(204);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
	});

	it('returns 200 for GET /healthz and applies CORS headers', async () => {
		const response = await worker.fetch(
			new Request('https://api.test/healthz', {
				headers: { Origin: 'http://localhost:5173' }
			}),
			makeEnv(),
			makeExecutionCtx()
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
		const body = (await response.json()) as { ok: boolean };
		expect(body.ok).toBe(true);
	});

	it('returns 405 for non-GET /healthz requests', async () => {
		const response = await worker.fetch(
			new Request('https://api.test/healthz', {
				method: 'POST',
				headers: { Origin: 'http://localhost:5173' }
			}),
			makeEnv(),
			makeExecutionCtx()
		);

		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('GET');
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
	});

	it('routes GET /graphql through the production Yoga instance', async () => {
		const response = await worker.fetch(
			new Request('https://api.test/graphql', {
				method: 'GET',
				headers: {
					accept: 'text/html',
					Origin: 'http://localhost:5173'
				}
			}),
			makeEnv({ GRAPHIQL: 'true' }),
			makeExecutionCtx()
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type') ?? '').toContain('text/html');
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
	});

	it('returns 404 for unknown paths and applies CORS headers', async () => {
		const response = await worker.fetch(
			new Request('https://api.test/missing', {
				headers: { Origin: 'http://localhost:5173' }
			}),
			makeEnv(),
			makeExecutionCtx()
		);

		expect(response.status).toBe(404);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
		expect(await response.text()).toBe('Not Found');
	});
});

describe('Phase 2 routes', () => {
	it('GET /downloads/123 dispatches to downloadSimfile route', async () => {
		const { getClientIp } = await import('./lib/rateLimiter');
		(getClientIp as ReturnType<typeof vi.fn>).mockReturnValueOnce('1.2.3.4');
		const env = makeEnv({ PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true' });
		const response = await worker.fetch(
			new Request('http://api/downloads/123', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('application/zip');
	});

	it('GET /downloads/123 returns 400 when client IP is unavailable', async () => {
		// getClientIp is mocked to return null by default
		const env = makeEnv({ PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true' });
		const response = await worker.fetch(
			new Request('http://api/downloads/123', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe('Unable to determine client IP for rate limiting.');
	});

	it('POST /downloads/bulk dispatches to downloadBulk route', async () => {
		const env = makeEnv({ PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true' });
		const response = await worker.fetch(
			new Request('http://api/downloads/bulk', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ids: [] })
			}),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(400);
	});

	it('POST /upload dispatches to upload route', async () => {
		const env = makeEnv();
		const response = await worker.fetch(
			new Request('http://api/upload', { method: 'POST', body: new FormData() }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(401);
	});

	it('405 on non-GET /downloads/:id', async () => {
		const env = makeEnv();
		const response = await worker.fetch(
			new Request('http://api/downloads/123', { method: 'POST' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(405);
	});

	it('400 on malformed /downloads/:id (non-numeric)', async () => {
		const env = makeEnv({ PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true' });
		const response = await worker.fetch(
			new Request('http://api/downloads/abc', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe('Invalid SimFile ID');
	});

	it('405 on GET /downloads/bulk', async () => {
		const env = makeEnv();
		const response = await worker.fetch(
			new Request('http://api/downloads/bulk', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(405);
	});

	it('CORS-wraps the /upload route response', async () => {
		const env = makeEnv({
			CORS_ALLOWED_ORIGINS: 'https://pre-prod.dtx.hapadona.com'
		});
		const response = await worker.fetch(
			new Request('http://api/upload', {
				method: 'POST',
				headers: { Origin: 'https://pre-prod.dtx.hapadona.com' }
			}),
			env,
			makeExecutionCtx()
		);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe(
			'https://pre-prod.dtx.hapadona.com'
		);
	});

	it('CORS-wraps 500 when a route handler throws', async () => {
		const { getSimfileOwner } = await import('./db/queries');
		(getSimfileOwner as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error('R2 listing failed')
		);

		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const env = makeEnv({
			PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true',
			CORS_ALLOWED_ORIGINS: 'http://localhost:5173'
		});
		const response = await worker.fetch(
			new Request('http://api/downloads/bulk', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					Origin: 'http://localhost:5173'
				},
				body: JSON.stringify({ ids: [1] })
			}),
			env,
			makeExecutionCtx()
		);

		expect(response.status).toBe(500);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe('Internal Server Error');
		expect(errorSpy).toHaveBeenCalledTimes(1);
		expect(errorSpy.mock.calls[0][1]).toBeInstanceOf(Error);
		errorSpy.mockRestore();
	});

	it('GET /simfiles/:id/set.def dispatches to setDef route', async () => {
		const env = makeEnv({
			DTXFILE_BUCKET: {
				get: vi.fn().mockResolvedValue(null)
			} as unknown as Env['DTXFILE_BUCKET']
		});
		const response = await worker.fetch(
			new Request('http://api/simfiles/1002/set.def', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(404);
	});

	it('405 on non-GET /simfiles/:id/set.def', async () => {
		const env = makeEnv();
		const response = await worker.fetch(
			new Request('http://api/simfiles/1002/set.def', { method: 'POST' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('GET');
	});

	it('400 on non-numeric id for /simfiles/:id/set.def', async () => {
		const env = makeEnv();
		const response = await worker.fetch(
			new Request('http://api/simfiles/abc/set.def', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(400);
	});

	it('GET /local-r2/<key> streams the local R2 object when RATE_LIMIT_ENV=local', async () => {
		const env = makeEnv({
			RATE_LIMIT_ENV: 'local',
			DTXFILE_BUCKET: {
				get: vi.fn().mockResolvedValue({
					arrayBuffer: vi
						.fn()
						.mockResolvedValue(new TextEncoder().encode('chart-bytes').buffer),
					httpMetadata: { contentType: 'application/octet-stream' }
				})
			} as unknown as Env['DTXFILE_BUCKET']
		});
		const response = await worker.fetch(
			new Request('http://api/local-r2/1001/song.dtx', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('application/octet-stream');
		expect(await response.text()).toBe('chart-bytes');
		expect(env.DTXFILE_BUCKET.get).toHaveBeenCalledWith('1001/song.dtx');
	});

	it('GET /local-r2/<key> decodes percent-encoded path segments', async () => {
		const env = makeEnv({
			RATE_LIMIT_ENV: 'local',
			DTXFILE_BUCKET: {
				get: vi.fn().mockResolvedValue({
					arrayBuffer: vi.fn().mockResolvedValue(new TextEncoder().encode('ok').buffer),
					httpMetadata: { contentType: 'text/plain' }
				})
			} as unknown as Env['DTXFILE_BUCKET']
		});
		const response = await worker.fetch(
			new Request('http://api/local-r2/1001/my%20file.dtx', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(200);
		expect(env.DTXFILE_BUCKET.get).toHaveBeenCalledWith('1001/my file.dtx');
	});

	it('GET /local-r2/<key> returns 404 for malformed percent-encoded segments', async () => {
		const env = makeEnv({
			RATE_LIMIT_ENV: 'local',
			DTXFILE_BUCKET: { get: vi.fn() } as unknown as Env['DTXFILE_BUCKET']
		});
		const response = await worker.fetch(
			new Request('http://api/local-r2/%', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(404);
		expect(env.DTXFILE_BUCKET.get).not.toHaveBeenCalled();
	});

	it('GET /local-r2/<key> returns 404 when the object is missing', async () => {
		const env = makeEnv({
			RATE_LIMIT_ENV: 'local',
			DTXFILE_BUCKET: {
				get: vi.fn().mockResolvedValue(null)
			} as unknown as Env['DTXFILE_BUCKET']
		});
		const response = await worker.fetch(
			new Request('http://api/local-r2/1001/missing.dtx', { method: 'GET' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(404);
	});

	it('405 on non-GET /local-r2/<key>', async () => {
		const env = makeEnv({ RATE_LIMIT_ENV: 'local' });
		const response = await worker.fetch(
			new Request('http://api/local-r2/1001/song.dtx', { method: 'POST' }),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('GET');
	});

	it('does not register /local-r2 outside the local environment', async () => {
		for (const rateLimitEnv of ['prod', 'pre-prod'] as const) {
			const env = makeEnv({ RATE_LIMIT_ENV: rateLimitEnv });
			const response = await worker.fetch(
				new Request('http://api/local-r2/1001/song.dtx', { method: 'GET' }),
				env,
				makeExecutionCtx()
			);
			expect(response.status).toBe(404);
		}
	});

	it('CORS-wraps 500 when downloadSimfile handler throws', async () => {
		const { getSimfileOwner } = await import('./db/queries');
		(getSimfileOwner as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('R2 error'));

		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const env = makeEnv({
			PUBLIC_ENABLE_BLOG_DOWNLOAD: 'true',
			CORS_ALLOWED_ORIGINS: 'http://localhost:5173'
		});
		const { getClientIp } = await import('./lib/rateLimiter');
		(getClientIp as ReturnType<typeof vi.fn>).mockReturnValueOnce('1.2.3.4');
		const response = await worker.fetch(
			new Request('http://api/downloads/123', {
				method: 'GET',
				headers: { Origin: 'http://localhost:5173' }
			}),
			env,
			makeExecutionCtx()
		);

		expect(response.status).toBe(500);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
		errorSpy.mockRestore();
	});

	it('CORS-wraps 500 when upload handler throws unexpectedly', async () => {
		authSessionMocks.resolveAuthSession.mockResolvedValueOnce({
			user: { id: 'u1', email: 't@t.com' } as never,
			session: {} as never
		});

		const { uploadSimfileFile } = await import('./services/uploads');
		(uploadSimfileFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error('R2 write failed')
		);

		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const env = makeEnv({
			CORS_ALLOWED_ORIGINS: 'http://localhost:5173'
		});
		const formData = new FormData();
		formData.append('file', new File(['content'], 'test.dtx'));
		formData.append('simFileId', '1');
		const response = await worker.fetch(
			new Request('http://api/upload', {
				method: 'POST',
				headers: { Origin: 'http://localhost:5173' },
				body: formData
			}),
			env,
			makeExecutionCtx()
		);

		expect(response.status).toBe(500);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
		errorSpy.mockRestore();
	});

	it('CORS-wraps 500 when setDef handler throws', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const env = makeEnv({
			CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
			DTXFILE_BUCKET: {
				get: vi.fn().mockRejectedValueOnce(new Error('R2 read failed'))
			} as unknown as Env['DTXFILE_BUCKET']
		});
		const response = await worker.fetch(
			new Request('http://api/simfiles/1002/set.def', {
				method: 'GET',
				headers: { Origin: 'http://localhost:5173' }
			}),
			env,
			makeExecutionCtx()
		);

		expect(response.status).toBe(500);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');
		errorSpy.mockRestore();
	});

	it('405 on non-POST /upload', async () => {
		const env = makeEnv({
			CORS_ALLOWED_ORIGINS: 'http://localhost:5173'
		});
		const response = await worker.fetch(
			new Request('http://api/upload', {
				method: 'GET',
				headers: { Origin: 'http://localhost:5173' }
			}),
			env,
			makeExecutionCtx()
		);
		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')).toBe('POST');
	});
});

describe('wrangler BGM Workflow names', () => {
	it('uses distinct Workflow names for prod and pre-prod generating workers', () => {
		const wrangler = JSON.parse(
			readFileSync(resolve(import.meta.dirname, '../wrangler.jsonc'), 'utf8')
		) as {
			workflows: Array<{ name: string; binding: string; class_name: string }>;
			vars?: Record<string, string>;
			env: Record<
				string,
				{
					workflows?: Array<{ name: string; binding: string; class_name: string }>;
					vars?: Record<string, string>;
				}
			>;
		};

		expect(wrangler.workflows).toEqual([
			{
				name: 'dtx-api-bgm-m4a',
				binding: 'BGM_M4A_WORKFLOW',
				class_name: 'GenerateBgmM4aWorkflow'
			}
		]);
		expect(wrangler.env['pre-prod'].workflows).toEqual([
			{
				name: 'dtx-api-bgm-m4a-preprod',
				binding: 'BGM_M4A_WORKFLOW',
				class_name: 'GenerateBgmM4aWorkflow'
			}
		]);
		expect(wrangler.env['pre-prod'].workflows?.[0]?.name).not.toBe(wrangler.workflows[0].name);
	});

	it('uses only supported rate-limit environments', () => {
		const wrangler = JSON.parse(
			readFileSync(resolve(import.meta.dirname, '../wrangler.jsonc'), 'utf8')
		) as {
			vars?: Record<string, string>;
			env: Record<string, { vars?: Record<string, string> }>;
		};

		expect([
			wrangler.vars?.RATE_LIMIT_ENV,
			...Object.values(wrangler.env).map((environment) => environment.vars?.RATE_LIMIT_ENV)
		]).toEqual(['local', 'prod', 'pre-prod']);
	});
});
