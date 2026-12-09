import { createYoga } from 'graphql-yoga';
import type { R2Bucket } from '@cloudflare/workers-types';
import { workerLogger } from '../lib/workerLogger';
import type { Ctx } from '../context';
import type { Env } from '../env';
import {
	createSimfileChartLoader,
	createSimfileContentExistenceLoader,
	createSimfileInventoryLoader
} from '../services/inventoryLoaders';

// Imported lazily so vi.mock registrations in consuming test files are
// honoured before the schema (which imports the mocked modules) loads.
const { schema } = await import('./index');

export const makeEnv = (): Env => ({
	DB: {} as Env['DB'],
	DTXFILE_BUCKET: {} as Env['DTXFILE_BUCKET'],
	RATE_LIMIT_API: {} as Env['RATE_LIMIT_API'],
	BETTER_AUTH_URL: 'https://api.test',
	BETTER_AUTH_SECRET: 'test-secret',
	DTX_WEB_URL: 'http://localhost:5173',
	AUTH_COOKIE_PREFIX: 'dtx-test',
	GOOGLE_AUTH_CLIENT_ID: 'google-client-id',
	GOOGLE_AUTH_CLIENT_SECRET: 'google-client-secret',
	RATE_LIMIT_ENV: 'pre-prod',
	GRAPHIQL: 'false',
	CORS_ALLOWED_ORIGINS: '',
	PUBLIC_ENABLE_BLOG_DOWNLOAD: 'false',
	PUBLIC_SIMFILE_BUCKET_URL: ''
});

export const makeCtx = (overrides: Partial<Ctx> = {}): Ctx => {
	const ctx: Ctx = {
		user: null,
		session: null,
		env: makeEnv(),
		db: {} as Ctx['db'],
		r2: {} as Ctx['r2'],
		kv: {} as Ctx['kv'],
		request: new Request('http://test'),
		logger: workerLogger,
		ownerByIdCache: new Map(),
		inventoryLoader: undefined as unknown as Ctx['inventoryLoader'],
		inventoryExistenceLoader: undefined as unknown as Ctx['inventoryExistenceLoader'],
		chartLoader: undefined as unknown as Ctx['chartLoader'],
		...overrides
	};
	ctx.inventoryLoader =
		overrides.inventoryLoader ?? createSimfileInventoryLoader(ctx.db as Ctx['db']);
	ctx.inventoryExistenceLoader =
		overrides.inventoryExistenceLoader ??
		createSimfileContentExistenceLoader(ctx.db as Ctx['db']);
	ctx.chartLoader = overrides.chartLoader ?? createSimfileChartLoader(ctx.db as Ctx['db']);
	return ctx;
};

/**
 * Records every R2 binding call made through the returned bucket so a reader
 * test can assert a complete GraphQL read issues no list/head probes.
 */
export type InstrumentedBucket = R2Bucket & { calls: string[] };

export const instrumentR2Bucket = (bucket: R2Bucket): InstrumentedBucket => {
	const calls: string[] = [];
	return new Proxy(bucket, {
		get(target, property) {
			if (property === 'calls') return calls;
			const value = Reflect.get(target, property);
			if (typeof value !== 'function') return value;
			return (...args: unknown[]) => {
				calls.push(String(property));
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		}
	}) as InstrumentedBucket;
};

type GraphQLTestResponse = {
	data?: Record<string, unknown> | null;
	errors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
};

export const runQuery = async (
	ctx: Ctx,
	body: Record<string, unknown>
): Promise<GraphQLTestResponse> => {
	const yoga = createYoga<{ ctx: Ctx }>({
		schema,
		context: (req) => req.ctx,
		maskedErrors: false,
		cors: false,
		landingPage: false
	});
	const response = await yoga.fetch(
		'http://test/graphql',
		{
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		},
		{ ctx }
	);
	return response.json() as Promise<GraphQLTestResponse>;
};
