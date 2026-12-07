/**
 * Read-only full-corpus parity runner for HPA-1045. Enumerates every D1
 * simfile ID/owner, executes the same GraphQL reads against the actual old
 * schema (a pre-change checkout root) and this branch's schema, and requires a
 * zero semantic JSON diff. Read-only: the R2 wrapper rejects put/delete and
 * records every read so the branch can be proven to issue none.
 *
 * Usage (old root = worktree/archive of the actual baseline revision):
 *   git worktree add /tmp/hpa1045-base <baseline-sha>
 *   (cd /tmp/hpa1045-base && bun install --frozen-lockfile)
 *   bun run --filter=dtx-api parity:inventory --env=local \
 *     --base-root=/tmp/hpa1045-base --out=/tmp/hpa1045-parity.json
 *
 * Remote environments use the same operator binding configs as the inventory
 * backfill and require CLOUDFLARE_API_TOKEN; no writes are performed.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { printSchema, type GraphQLSchema } from 'graphql';
import { createYoga } from 'graphql-yoga';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { workerLogger } from '../lib/workerLogger';
import {
	createSimfileChartLoader,
	createSimfileInventoryLoader
} from '../services/inventoryLoaders';

export type ParityEnv = 'local' | 'pre-prod' | 'production';

export type CorpusRow = { id: number; userId: string; isPublished: number };

export type ParityScenario = { name: string; ownerId: string | null; query: string };

export type ParityFailure = { scenario: string; status: string; firstDiff: string };

export type ParityEvidence = {
	result: 'PASS' | 'FAIL';
	environment: ParityEnv;
	baseRoot: string;
	readOnly: true;
	corpus: {
		simfiles: number;
		published: number;
		owners: Array<{ owner: string; simfiles: number; published: number }>;
	};
	scenarios: { total: number; passed: number; failed: number };
	failures: ParityFailure[];
	branchR2Calls: Record<string, number>;
	sdlOnlyFileNameDiff: boolean;
};

type SchemaResponse = { status: number; body: unknown };

type R2Counters = Record<string, number>;

export type RunCorpusParityInput = {
	environment: ParityEnv;
	baseRoot: string;
	branchSchema: GraphQLSchema;
	baseSchema: GraphQLSchema;
	corpus: CorpusRow[];
	db: D1Database;
	bucket: R2Bucket;
	pageSize?: number;
};

const LIST_FIELDS = `
	id title artist bpm userId isPublished displayId downloadUrl googleDriveFileId
	previewUrl videoPreviewUrl publishDate createdAt updatedAt
	hasUploadedFiles
	files { key size uploaded }
	dtxFiles { id label level fileUrl }`;

const DETAIL_FIELDS = `
	id title artist bpm userId isPublished displayId downloadUrl googleDriveFileId
	previewUrl videoPreviewUrl publishDate createdAt updatedAt
	hasUploadedFiles
	files { key size uploaded }
	dtxFiles {
		id label level fileUrl
		myChartScore {
			id playCount clearCount fullCombo maxCombo bestAchievementRate bestRankLabel lastPlayedAt
			scores { id score isBest achievementRate rankLabel cleared perfect great good poor miss performedAt displayOrder }
		}
	}`;

const CHART_META_FIELDS = 'id dtxFiles { id fileSizeBytes fileEncoding }';

export const hashOwner = (ownerId: string): string =>
	createHash('sha256').update(ownerId).digest('hex').slice(0, 12);

const pagesFor = (rows: number, pageSize: number): number =>
	Math.max(1, Math.ceil(rows / pageSize));

/** Builds the corpus-wide read set: paginated lists plus per-simfile details. */
export const buildScenarios = (corpus: CorpusRow[], pageSize: number): ParityScenario[] => {
	const scenarios: ParityScenario[] = [];
	const published = corpus.filter((row) => row.isPublished === 1);
	for (let page = 1; page <= pagesFor(published.length, pageSize); page++) {
		scenarios.push({
			name: `PUBLISHED list page ${page}`,
			ownerId: null,
			query: `{ simfiles(scope: PUBLISHED, page: ${page}, pageSize: ${pageSize}) { count data { ${LIST_FIELDS} } } }`
		});
	}

	const ownerIds = [...new Set(corpus.map((row) => row.userId))].sort();
	for (const ownerId of ownerIds) {
		const owned = corpus.filter((row) => row.userId === ownerId);
		const label = hashOwner(ownerId);
		for (let page = 1; page <= pagesFor(owned.length, pageSize); page++) {
			scenarios.push({
				name: `MINE ${label} page ${page}`,
				ownerId,
				query: `{ simfiles(scope: MINE, page: ${page}, pageSize: ${pageSize}) { count data { ${LIST_FIELDS} } } }`
			});
		}
		scenarios.push({
			name: `nextDisplayId ${label}`,
			ownerId,
			query: '{ nextDisplayId }'
		});
		scenarios.push({
			name: `myScoredSimfiles ${label}`,
			ownerId,
			query: `{ myScoredSimfiles { count data { id dtxFiles { id label myChartScore { playCount bestRankLabel fullCombo scores { score displayOrder } } } } } }`
		});
	}

	const otherOwnerFor = (ownerId: string): string | null =>
		ownerIds.find((candidate) => candidate !== ownerId) ?? null;
	for (const row of corpus) {
		scenarios.push({
			name: `detail ${row.id} owner inventory`,
			ownerId: row.userId,
			query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`
		});
		scenarios.push({
			name: `detail ${row.id} owner chart meta`,
			ownerId: row.userId,
			query: `{ simfile(id: "${row.id}") { ${CHART_META_FIELDS} } }`
		});
		if (row.isPublished === 1) {
			scenarios.push({
				name: `detail ${row.id} anonymous inventory`,
				ownerId: null,
				query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`
			});
		} else {
			const other = otherOwnerFor(row.userId);
			if (other) {
				scenarios.push({
					name: `detail ${row.id} other-owner inventory`,
					ownerId: other,
					query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`
				});
			}
		}
	}
	return scenarios;
};

/** First JSON path where the two responses differ, without echoing values. */
export const firstDiffPath = (left: unknown, right: unknown, path = '$'): string => {
	if (isDeepStrictEqual(left, right)) return path;
	if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
		return path;
	}
	const leftObject = left as Record<string, unknown>;
	const rightObject = right as Record<string, unknown>;
	const keys = [...new Set([...Object.keys(leftObject), ...Object.keys(rightObject)])].sort();
	for (const key of keys) {
		if (!isDeepStrictEqual(leftObject[key], rightObject[key])) {
			return firstDiffPath(leftObject[key], rightObject[key], `${path}.${key}`);
		}
	}
	return path;
};

const normalizeBody = (result: Record<string, unknown>): Record<string, unknown> => ({
	key: result.key,
	etag: result.etag,
	httpEtag: result.httpEtag,
	size: result.size,
	uploaded: result.uploaded,
	httpMetadata: result.httpMetadata,
	customMetadata: result.customMetadata,
	range: result.range,
	checksums: result.checksums,
	bodyUsed: false,
	get body() {
		return result.body;
	},
	arrayBuffer: () => (result.arrayBuffer as () => Promise<ArrayBuffer>)(),
	text: () => (result.text as () => Promise<string>)(),
	json: () => (result.json as () => Promise<unknown>)(),
	blob: () => (result.blob as () => Promise<Blob>)()
});

/**
 * Read-only R2 wrapper: Wrangler's proxy object is consumed on `.body`, so
 * normalize `get` results; reject put/delete and count every call per schema.
 */
export const wrapReadOnlyBucket = (
	bucket: R2Bucket,
	counters: { branch: R2Counters; base: R2Counters },
	active: () => 'branch' | 'base'
): R2Bucket =>
	new Proxy(bucket, {
		get(target, property) {
			const name = String(property);
			if (name === 'put' || name === 'delete') {
				return () => {
					throw new Error(`parity runner is read-only: R2 ${name} called`);
				};
			}
			const value = Reflect.get(target, property);
			if (typeof value !== 'function') return value;
			if (name === 'get') {
				return async (key: string, options?: unknown) => {
					counters[active()][name] = (counters[active()][name] ?? 0) + 1;
					const result = await (
						value as (k: string, o?: unknown) => Promise<Record<string, unknown> | null>
					).call(target, key, options);
					if (!result || typeof result.arrayBuffer !== 'function') return result;
					return normalizeBody(result);
				};
			}
			return (...args: unknown[]) => {
				counters[active()][name] = (counters[active()][name] ?? 0) + 1;
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		}
	}) as R2Bucket;

const makeContext = (
	userId: string | null,
	env: Record<string, unknown>,
	db: D1Database,
	bucket: R2Bucket
): Record<string, unknown> => ({
	user: userId ? { id: userId } : null,
	session: null,
	env,
	db,
	r2: bucket,
	kv: {},
	request: new Request('http://operator.test/graphql'),
	logger: workerLogger,
	ownerByIdCache: new Map(),
	inventoryLoader: createSimfileInventoryLoader(db),
	chartLoader: createSimfileChartLoader(db),
	// Old-root request caches, fresh per request.
	hasUploadedFilesCache: new Map(),
	filesCache: new Map(),
	catalogFilesCache: new Map(),
	chartScoresCache: new Map()
});

const makeRunner = (schema: GraphQLSchema) => {
	const yoga = createYoga<{ ctx: Record<string, unknown> }>({
		schema,
		context: (request) => request.ctx,
		maskedErrors: false,
		cors: false,
		landingPage: false
	});
	return async (
		ownerId: string | null,
		query: string,
		env: Record<string, unknown>,
		db: D1Database,
		bucket: R2Bucket
	): Promise<SchemaResponse> => {
		const response = await yoga.fetch(
			'http://operator.test/graphql',
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ query })
			},
			{ ctx: makeContext(ownerId, env, db, bucket) }
		);
		return { status: response.status, body: await response.json() };
	};
};

export const runCorpusParity = async ({
	environment,
	baseRoot,
	branchSchema,
	baseSchema,
	corpus,
	db,
	bucket,
	pageSize = 100
}: RunCorpusParityInput): Promise<ParityEvidence> => {
	const scenarios = buildScenarios(corpus, pageSize);
	const counters = {
		branch: {} as R2Counters,
		base: {} as R2Counters
	};
	let activeSchema: 'branch' | 'base' = 'branch';
	const wrappedBucket = wrapReadOnlyBucket(bucket, counters, () => activeSchema);
	const env = {
		DB: db,
		DTXFILE_BUCKET: wrappedBucket,
		RATE_LIMIT_API: {},
		BETTER_AUTH_URL: 'https://api.test',
		BETTER_AUTH_SECRET: 'test-secret',
		DTX_WEB_URL: 'https://web.test',
		AUTH_COOKIE_PREFIX: 'dtx-test',
		GOOGLE_AUTH_CLIENT_ID: 'id',
		GOOGLE_AUTH_CLIENT_SECRET: 'secret',
		RATE_LIMIT_ENV: 'local',
		GRAPHIQL: 'false',
		CORS_ALLOWED_ORIGINS: '',
		PUBLIC_ENABLE_BLOG_DOWNLOAD: 'false',
		PUBLIC_SIMFILE_BUCKET_URL: 'https://charts.test'
	};

	const runBranch = makeRunner(branchSchema);
	const runBase = makeRunner(baseSchema);
	const failures: ParityFailure[] = [];

	for (const scenario of scenarios) {
		activeSchema = 'branch';
		const branch = await runBranch(scenario.ownerId, scenario.query, env, db, wrappedBucket);
		activeSchema = 'base';
		const base = await runBase(scenario.ownerId, scenario.query, env, db, wrappedBucket);
		if (branch.status !== base.status || !isDeepStrictEqual(branch.body, base.body)) {
			failures.push({
				scenario: scenario.name,
				status: `${branch.status}/${base.status}`,
				firstDiff: firstDiffPath(branch.body, base.body)
			});
		}
	}

	const branchR2Calls = counters.branch;
	const branchRead = ['get', 'list', 'head', 'put', 'delete'].some(
		(call) => (branchR2Calls[call] ?? 0) > 0
	);
	if (branchRead) {
		failures.push({
			scenario: 'branch R2 reads',
			status: 'unexpected',
			firstDiff: JSON.stringify(branchR2Calls)
		});
	}

	const branchSdl = printSchema(branchSchema);
	const baseSdl = printSchema(baseSchema);
	const sdlOnlyFileNameDiff = branchSdl.replace('  fileName: String!\n', '') === baseSdl;
	if (!sdlOnlyFileNameDiff) {
		failures.push({ scenario: 'SDL', status: 'diff', firstDiff: '$.sdl' });
	}

	const ownerIds = [...new Set(corpus.map((row) => row.userId))].sort();
	const scenarioFailures = failures.filter((failure) =>
		scenarios.some((scenario) => scenario.name === failure.scenario)
	);
	return {
		result: failures.length === 0 ? 'PASS' : 'FAIL',
		environment,
		baseRoot,
		readOnly: true,
		corpus: {
			simfiles: corpus.length,
			published: corpus.filter((row) => row.isPublished === 1).length,
			owners: ownerIds.map((ownerId) => {
				const owned = corpus.filter((row) => row.userId === ownerId);
				return {
					owner: hashOwner(ownerId),
					simfiles: owned.length,
					published: owned.filter((row) => row.isPublished === 1).length
				};
			})
		},
		scenarios: {
			total: scenarios.length,
			passed: scenarios.length - scenarioFailures.length,
			failed: failures.length
		},
		failures,
		branchR2Calls,
		sdlOnlyFileNameDiff
	};
};

export const parseParityArgs = (
	args: string[]
): { env: ParityEnv; baseRoot: string; out?: string; pageSize: number } => {
	let env: ParityEnv | undefined;
	let baseRoot: string | undefined;
	let out: string | undefined;
	let pageSize = 100;
	for (const arg of args) {
		if (arg.startsWith('--env=')) {
			const value = arg.slice('--env='.length);
			if (value !== 'local' && value !== 'pre-prod' && value !== 'production') {
				throw new Error(`Unknown environment: ${value}`);
			}
			env = value;
			continue;
		}
		if (arg.startsWith('--base-root=')) {
			baseRoot = arg.slice('--base-root='.length);
			continue;
		}
		if (arg.startsWith('--out=')) {
			out = arg.slice('--out='.length);
			continue;
		}
		if (arg.startsWith('--page-size=')) {
			pageSize = Number(arg.slice('--page-size='.length));
			continue;
		}
		throw new Error(`Unknown argument: ${arg}`);
	}
	if (!env) throw new Error('--env=local|pre-prod|production is required');
	if (!baseRoot) throw new Error('--base-root=<pre-change checkout root> is required');
	if (!Number.isSafeInteger(pageSize) || pageSize <= 0 || pageSize > 100) {
		throw new Error('--page-size must be an integer between 1 and 100');
	}
	return { env, baseRoot, out, pageSize };
};

const OPERATOR_CONFIGS: Record<ParityEnv, string> = {
	local: 'operator/wrangler.local.jsonc',
	'pre-prod': 'operator/wrangler.pre-prod.jsonc',
	production: 'operator/wrangler.production.jsonc'
};

const packageRoot = new URL('../../', import.meta.url);

const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export const runCli = async (
	args: string[],
	env: Record<string, string | undefined> = process.env
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
	let proxy: { env: Record<string, unknown>; dispose: () => Promise<void> } | undefined;
	try {
		const parsed = parseParityArgs(args);
		const baseRoot = resolve(parsed.baseRoot);
		const currentRoot = resolve(fileURLToPath(packageRoot), '..', '..');
		if (baseRoot === currentRoot) {
			throw new Error('--base-root must be a pre-change checkout, not this repository');
		}
		if (!existsSync(join(baseRoot, 'packages/dtx-api/src/schema/index.ts'))) {
			throw new Error(`--base-root does not contain packages/dtx-api/src/schema/index.ts`);
		}
		const { getPlatformProxy } = await import('wrangler');
		const configPath = fileURLToPath(new URL(OPERATOR_CONFIGS[parsed.env], packageRoot));
		const platformProxy = await getPlatformProxy({
			configPath,
			...(parsed.env === 'local'
				? {
						persist: {
							path:
								env.DTX_BACKFILL_PERSIST_TO ??
								fileURLToPath(new URL('.wrangler/state/v3', packageRoot))
						}
					}
				: { remoteBindings: true })
		});
		proxy = platformProxy;
		const db = platformProxy.env.DB as D1Database;
		const bucket = platformProxy.env.DTXFILE_BUCKET as R2Bucket;
		const { results } = await db
			.prepare('SELECT id, user_id, is_published FROM simfiles ORDER BY id')
			.all<{ id: number; user_id: string; is_published: number }>();
		const corpus: CorpusRow[] = results.map((row) => ({
			id: row.id,
			userId: row.user_id,
			isPublished: row.is_published
		}));
		const { schema: branchSchema } = await import(
			join(fileURLToPath(packageRoot), 'src/schema/index.ts')
		);
		const { schema: baseSchema } = await import(
			join(baseRoot, 'packages/dtx-api/src/schema/index.ts')
		);
		const evidence = await runCorpusParity({
			environment: parsed.env,
			baseRoot,
			branchSchema,
			baseSchema,
			corpus,
			db,
			bucket,
			pageSize: parsed.pageSize
		});
		const json = JSON.stringify(evidence, null, 2);
		if (parsed.out) writeFileSync(parsed.out, `${json}\n`);
		const summary = [
			`${evidence.result}: ${evidence.corpus.simfiles} simfiles, ` +
				`${evidence.corpus.published} published, ${evidence.corpus.owners.length} owners, ` +
				`${evidence.scenarios.total} scenarios, ${evidence.failures.length} failures`,
			`branch R2 calls: ${JSON.stringify(evidence.branchR2Calls)}`,
			`sdl only fileName diff: ${evidence.sdlOnlyFileNameDiff}`,
			parsed.out ? `evidence: ${parsed.out}` : json
		].join('\n');
		return {
			exitCode: evidence.result === 'PASS' ? 0 : 1,
			stdout: summary,
			stderr: evidence.failures
				.map((failure) => `${failure.scenario}: ${failure.status} at ${failure.firstDiff}`)
				.join('\n')
		};
	} catch (error) {
		return { exitCode: 1, stdout: '', stderr: errorMessage(error) };
	} finally {
		await proxy?.dispose();
	}
};

export const main = async (args: string[]): Promise<void> => {
	const result = await runCli(args);
	if (result.stdout) console.log(result.stdout);
	if (result.stderr) console.error(result.stderr);
	process.exit(result.exitCode);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main(process.argv.slice(2));
}
