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
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
	GraphQLList,
	GraphQLNonNull,
	GraphQLObjectType,
	printSchema,
	type GraphQLField,
	type GraphQLNullableOutputType,
	type GraphQLOutputType,
	type GraphQLSchema
} from 'graphql';
import { createYoga } from 'graphql-yoga';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { workerLogger } from '../lib/workerLogger';
import {
	createSimfileChartLoader,
	createSimfileContentExistenceLoader,
	createSimfileInventoryLoader
} from '../services/inventoryLoaders';

export type ParityEnv = 'local' | 'pre-prod' | 'production';

export type CorpusRow = {
	id: number;
	userId: string;
	isPublished: number;
	/** Enumerated D1 chart rows for this simfile, ascending id. */
	chartIds: number[];
	/** Chart rows with both a declared key and a matching inventory object. */
	presentChartIds?: number[];
};

/** What the response must contain, independent of the old-schema response. */
export type ScenarioExpectation =
	| {
			kind: 'list';
			field: 'simfiles' | 'myScoredSimfiles';
			ownerId: string | null;
			label: string;
			expectedIds: number[];
			expectedCount: number;
	  }
	| {
			kind: 'detail';
			simfileId: number;
			/** An unpublished row read by another owner must be denied as null. */
			expectNull: boolean;
			/** The separately-probed chart metadata read may carry expected INTERNAL errors. */
			allowErrors: boolean;
			/** When set, execute against a schema view filtered to this one chart. */
			chartId?: number;
	  }
	| { kind: 'scalar' };

export type ParityScenario = {
	name: string;
	ownerId: string | null;
	query: string;
	expectation: ScenarioExpectation;
};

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
	scenarios: {
		total: number;
		passed: number;
		/** Distinct scenario names with at least one failure. */
		failed: number;
		/** All failure entries, including non-scenario gates (SDL, R2, coverage). */
		gateFailures: number;
	};
	failures: ParityFailure[];
	branchR2Calls: Record<string, number>;
	sdlOnlyFileNameDiff: boolean;
};

export type SchemaResponse = { status: number; body: unknown };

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
	/** Enumerated scored simfile IDs per owner, for the myScoredSimfiles lists. */
	scoredIdsByOwner?: Record<string, number[]>;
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

/**
 * Every scoring user gets a scored-list context; expected IDs exist only for
 * scores on simfiles visible to that user. A scorer whose only scores are on
 * another owner's unpublished simfiles therefore keeps an empty expectation.
 */
export const buildScoredIdsByOwner = (
	scoringUsers: Array<{ user_id: string }>,
	visibleScores: Array<{ user_id: string; simfile_id: number }>
): Record<string, number[]> => {
	const scoredIdsByOwner: Record<string, number[]> = {};
	for (const row of scoringUsers) scoredIdsByOwner[row.user_id] = [];
	for (const row of visibleScores) {
		(scoredIdsByOwner[row.user_id] ??= []).push(row.simfile_id);
	}
	return scoredIdsByOwner;
};

/** Builds the corpus-wide read set: paginated lists plus per-simfile details. */
export const buildScenarios = (
	corpus: CorpusRow[],
	pageSize: number,
	scoredIdsByOwner: Record<string, number[]> = {}
): ParityScenario[] => {
	const scenarios: ParityScenario[] = [];
	const published = corpus.filter((row) => row.isPublished === 1);
	const publishedIds = published.map((row) => row.id);
	for (let page = 1; page <= pagesFor(published.length, pageSize); page++) {
		scenarios.push({
			name: `PUBLISHED list page ${page}`,
			ownerId: null,
			query: `{ simfiles(scope: PUBLISHED, page: ${page}, pageSize: ${pageSize}) { count data { ${LIST_FIELDS} } } }`,
			expectation: {
				kind: 'list',
				field: 'simfiles',
				ownerId: null,
				label: 'PUBLISHED list',
				expectedIds: publishedIds,
				expectedCount: published.length
			}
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
				query: `{ simfiles(scope: MINE, page: ${page}, pageSize: ${pageSize}) { count data { ${LIST_FIELDS} } } }`,
				expectation: {
					kind: 'list',
					field: 'simfiles',
					ownerId,
					label: `MINE ${label} list`,
					expectedIds: owned.map((row) => row.id),
					expectedCount: owned.length
				}
			});
		}
		scenarios.push({
			name: `nextDisplayId ${label}`,
			ownerId,
			query: '{ nextDisplayId }',
			expectation: { kind: 'scalar' }
		});
	}

	// Scored users need not own a simfile: scoring another owner's published
	// simfile is enough, so the scored-list set is owners ∪ enumerated scorers.
	const scoredOwnerIds = [...new Set([...ownerIds, ...Object.keys(scoredIdsByOwner)])].sort();
	for (const ownerId of scoredOwnerIds) {
		const label = hashOwner(ownerId);
		const scored = scoredIdsByOwner[ownerId] ?? [];
		for (let page = 1; page <= pagesFor(scored.length, pageSize); page++) {
			scenarios.push({
				name: `myScoredSimfiles ${label} page ${page}`,
				ownerId,
				query: `{ myScoredSimfiles(page: ${page}, pageSize: ${pageSize}) { count data { id dtxFiles { id label myChartScore { playCount bestRankLabel fullCombo scores { score displayOrder } } } } } }`,
				expectation: {
					kind: 'list',
					field: 'myScoredSimfiles',
					ownerId,
					label: `myScoredSimfiles ${label} list`,
					expectedIds: scored,
					expectedCount: scored.length
				}
			});
		}
	}

	const otherOwnerFor = (ownerId: string): string | null =>
		ownerIds.find((candidate) => candidate !== ownerId) ?? null;
	for (const row of corpus) {
		scenarios.push({
			name: `detail ${row.id} owner inventory`,
			ownerId: row.userId,
			query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`,
			expectation: {
				kind: 'detail',
				simfileId: row.id,
				expectNull: false,
				allowErrors: false
			}
		});
		scenarios.push({
			name: `detail ${row.id} owner chart meta`,
			ownerId: row.userId,
			query: `{ simfile(id: "${row.id}") { ${CHART_META_FIELDS} } }`,
			expectation: { kind: 'detail', simfileId: row.id, expectNull: false, allowErrors: true }
		});
		// A missing sibling can null-propagate the unfiltered metadata probe before
		// present charts are compared. Re-probe each present chart through a schema
		// view whose simfile row contains only that chart.
		for (const chartId of row.presentChartIds ?? []) {
			scenarios.push({
				name: `detail ${row.id} chart ${chartId} metadata`,
				ownerId: row.userId,
				query: `{ simfile(id: "${row.id}") { ${CHART_META_FIELDS} } }`,
				expectation: {
					kind: 'detail',
					simfileId: row.id,
					expectNull: false,
					allowErrors: false,
					chartId
				}
			});
		}
		if (row.isPublished === 1) {
			scenarios.push({
				name: `detail ${row.id} anonymous inventory`,
				ownerId: null,
				query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`,
				expectation: {
					kind: 'detail',
					simfileId: row.id,
					expectNull: false,
					allowErrors: false
				}
			});
		} else {
			scenarios.push({
				name: `detail ${row.id} anonymous denial`,
				ownerId: null,
				query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`,
				expectation: {
					kind: 'detail',
					simfileId: row.id,
					expectNull: true,
					allowErrors: false
				}
			});
			const other = otherOwnerFor(row.userId);
			if (other) {
				scenarios.push({
					name: `detail ${row.id} other-owner inventory`,
					ownerId: other,
					query: `{ simfile(id: "${row.id}") { ${DETAIL_FIELDS} } }`,
					expectation: {
						kind: 'detail',
						simfileId: row.id,
						expectNull: true,
						allowErrors: false
					}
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

const stableCacheKey = (value: unknown): string =>
	JSON.stringify(value, (_key, nested: unknown) => {
		if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return nested;
		return Object.fromEntries(
			Object.entries(nested).sort(([left], [right]) => left.localeCompare(right))
		);
	});

const R2_REMOTE_CONCURRENCY = 8;
const R2_READ_RETRIES = 2;

const createLimiter = (limit: number) => {
	let running = 0;
	const waiting: Array<() => Promise<void>> = [];
	const pump = () => {
		while (running < limit && waiting.length > 0) {
			running += 1;
			void waiting.shift()!().finally(() => {
				running -= 1;
				pump();
			});
		}
	};
	return <T>(read: () => Promise<T>): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			waiting.push(() => read().then(resolve, reject));
			pump();
		});
};

const isTransientR2ReadError = (error: unknown): boolean => {
	const message = error instanceof Error ? error.message : String(error);
	return ['fetch failed', 'ECONNRESET', 'ETIMEDOUT', 'socket hang up', 'terminated'].some(
		(part) => message.includes(part)
	);
};

const readRemoteR2 = async <T>(
	limiter: ReturnType<typeof createLimiter>,
	read: () => Promise<T>
): Promise<T> => {
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await limiter(read);
		} catch (error) {
			if (attempt >= R2_READ_RETRIES || !isTransientR2ReadError(error)) throw error;
			await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
		}
	}
};

const cacheBodyResult = async (
	result: Record<string, unknown>
): Promise<Record<string, unknown>> => {
	const bytes = await (result.arrayBuffer as () => Promise<ArrayBuffer>).call(result);
	const copyBytes = () => bytes.slice(0);
	const contentType = asObject(result.httpMetadata)?.contentType;
	return {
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
			return result.body == null ? null : new Blob([copyBytes()]).stream();
		},
		arrayBuffer: () => Promise.resolve(copyBytes()),
		text: () => Promise.resolve(new TextDecoder().decode(copyBytes())),
		json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(copyBytes()))),
		blob: () =>
			Promise.resolve(
				new Blob(
					[copyBytes()],
					typeof contentType === 'string' ? { type: contentType } : undefined
				)
			)
	};
};

/**
 * Read-only R2 wrapper: Wrangler's proxy object is consumed on `.body`, so
 * normalize `get` results; reject put/delete and count every call per schema.
 * The catalog is frozen during parity, so identical reads are deduplicated
 * without changing the frozen observable state. Remote proxy reads are also
 * bounded/retried: unbounded legacy resolver fan-out exhausts the proxy
 * before the cache can warm.
 */
export const wrapReadOnlyBucket = (
	bucket: R2Bucket,
	counters: { branch: R2Counters; base: R2Counters },
	active: () => 'branch' | 'base'
): R2Bucket => {
	const getCache = new Map<string, Promise<Record<string, unknown> | null>>();
	const listCache = new Map<string, Promise<unknown>>();
	const limiter = createLimiter(R2_REMOTE_CONCURRENCY);
	return new Proxy(bucket, {
		get(target, property) {
			const name = String(property);
			if (name === 'put' || name === 'delete') {
				return () => {
					counters[active()][name] = (counters[active()][name] ?? 0) + 1;
					throw new Error(`parity runner is read-only: R2 ${name} called`);
				};
			}
			const value = Reflect.get(target, property);
			if (typeof value !== 'function') return value;
			if (name === 'get') {
				return async (key: string, options?: unknown) => {
					counters[active()][name] = (counters[active()][name] ?? 0) + 1;
					const cacheKey = stableCacheKey([key, options]);
					const cached = getCache.get(cacheKey);
					if (cached) return cached;
					const promise = readRemoteR2(limiter, async () =>
						(
							value as (
								k: string,
								o?: unknown
							) => Promise<Record<string, unknown> | null>
						)
							.call(target, key, options)
							.then((result) =>
								result && typeof result.arrayBuffer === 'function'
									? cacheBodyResult(result)
									: result
							)
					);
					getCache.set(cacheKey, promise);
					promise.catch(() => getCache.delete(cacheKey));
					return promise;
				};
			}
			if (name === 'list') {
				return (options?: unknown) => {
					counters[active()][name] = (counters[active()][name] ?? 0) + 1;
					const cacheKey = stableCacheKey([options]);
					const cached = listCache.get(cacheKey);
					if (cached) return cached;
					const promise = readRemoteR2(limiter, () =>
						(value as (o?: unknown) => Promise<unknown>).call(target, options)
					);
					listCache.set(cacheKey, promise);
					promise.catch(() => listCache.delete(cacheKey));
					return promise;
				};
			}
			return (...args: unknown[]) => {
				counters[active()][name] = (counters[active()][name] ?? 0) + 1;
				return (value as (...a: unknown[]) => unknown).apply(target, args);
			};
		}
	}) as R2Bucket;
};

export const normalizeBranchSdl = (branchSdl: string): string | null => {
	const inputBlockMatch = /input DtxFileInput \{\n(?: {2}[^\n]+\n)+\}/.exec(branchSdl);
	if (!inputBlockMatch) return null;
	const inputBlock = inputBlockMatch[0];
	const fileNameLine = '  fileName: String!\n';
	if (!inputBlock.includes(fileNameLine)) return null;
	return branchSdl.replace(inputBlock, inputBlock.replace(fileNameLine, ''));
};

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
	inventoryExistenceLoader: createSimfileContentExistenceLoader(db),
	chartLoader: createSimfileChartLoader(db),
	// Old-root request caches, fresh per request.
	hasUploadedFilesCache: new Map(),
	filesCache: new Map(),
	catalogFilesCache: new Map(),
	chartScoresCache: new Map()
});

/**
 * Returns a schema whose Simfile.dtxFiles resolver emits only one chart parent.
 * Filtering at the child-field boundary (rather than in Query.simfile) keeps
 * the baseline resolver's full row set and positional indexes intact while it
 * builds those parents; legacy chart matching is positional.
 *
 * The filtered schema intentionally contains only Query.simfile. It exists for
 * the isolated metadata probes, and omitting the other root fields avoids
 * carrying a second Simfile type into the type map.
 */
export const schemaWithSimfileChartFilter = (
	schema: GraphQLSchema,
	chartId: number
): GraphQLSchema => {
	const queryType = schema.getQueryType();
	if (!queryType) return schema;
	const simfileField = queryType.getFields().simfile;
	const simfileType = schema.getType('Simfile');
	if (!simfileField || !(simfileType instanceof GraphQLObjectType)) return schema;

	const copyField = (field: GraphQLField<unknown, unknown>) => ({
		description: field.description,
		type: field.type,
		args: Object.fromEntries(field.args.map((arg) => [arg.name, arg])),
		resolve: field.resolve,
		subscribe: field.subscribe,
		deprecationReason: field.deprecationReason,
		extensions: field.extensions,
		astNode: field.astNode
	});
	const replaceOutputType = (
		type: GraphQLOutputType,
		original: GraphQLObjectType,
		replacement: GraphQLObjectType
	): GraphQLOutputType => {
		if (type === original) return replacement;
		if (type instanceof GraphQLNonNull) {
			return new GraphQLNonNull(
				replaceOutputType(type.ofType, original, replacement) as GraphQLNullableOutputType
			);
		}
		if (type instanceof GraphQLList) {
			return new GraphQLList(replaceOutputType(type.ofType, original, replacement));
		}
		return type;
	};

	// Use the schema's own constructors. Besides avoiding a duplicate-graphql
	// realm in tests, this is required when the baseline checkout's imports are
	// hooked onto this checkout's GraphQL module.
	const ObjectTypeConstructor = queryType.constructor as typeof GraphQLObjectType;
	const SchemaConstructor = schema.constructor as typeof GraphQLSchema;
	const filteredSimfileType = new ObjectTypeConstructor({
		name: simfileType.name,
		description: simfileType.description,
		interfaces: simfileType.getInterfaces(),
		isTypeOf: simfileType.isTypeOf,
		extensions: simfileType.extensions,
		astNode: simfileType.astNode,
		extensionASTNodes: simfileType.extensionASTNodes,
		fields: () =>
			Object.fromEntries(
				Object.entries(simfileType.getFields()).map(([name, field]) => {
					const copied = copyField(field);
					if (name !== 'dtxFiles') return [name, copied];
					return [
						name,
						{
							...copied,
							resolve: async (
								source: unknown,
								args: never,
								context: unknown,
								info: never
							) => {
								const result = await field.resolve?.(source, args, context, info);
								if (!Array.isArray(result)) return result;
								return result.filter(
									(file) =>
										String((file as { id?: unknown })?.id) === String(chartId)
								);
							}
						}
					];
				})
			)
	});
	const filteredQuery = new ObjectTypeConstructor({
		name: queryType.name,
		description: queryType.description,
		interfaces: queryType.getInterfaces(),
		isTypeOf: queryType.isTypeOf,
		extensions: queryType.extensions,
		astNode: queryType.astNode,
		extensionASTNodes: queryType.extensionASTNodes,
		fields: () => ({
			simfile: {
				...copyField(simfileField),
				type: replaceOutputType(simfileField.type, simfileType, filteredSimfileType)
			}
		})
	});
	return new SchemaConstructor({
		...schema.toConfig(),
		query: filteredQuery,
		mutation: undefined,
		subscription: undefined,
		types: undefined
	});
};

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

type JsonObject = Record<string, unknown>;

const asObject = (value: unknown): JsonObject | null =>
	typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as JsonObject)
		: null;

const idText = (value: unknown): string | null => {
	if (typeof value === 'string' && value.length > 0) return value;
	if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
	return null;
};

const responseErrors = (response: SchemaResponse): unknown[] => {
	const errors = asObject(response.body)?.errors;
	return Array.isArray(errors) ? errors : [];
};

const hasErrors = (response: SchemaResponse): boolean => responseErrors(response).length > 0;

const errorCode = (error: unknown): unknown => asObject(asObject(error)?.extensions)?.code;

const errorText = (error: unknown): string => {
	const message = asObject(error)?.message;
	return typeof message === 'string' ? message : '';
};

/** Transient Wrangler remote-binding failures; persistent SQL/schema errors still fail after retries. */
export const hasTransientInfrastructureError = (response: SchemaResponse): boolean =>
	responseErrors(response).some((error) => {
		const message = errorText(error);
		return message.includes('fetch failed') || message.startsWith('Failed query:');
	});

const dataObject = (response: SchemaResponse): JsonObject | null =>
	asObject(asObject(response.body)?.data);

const chartIdsOf = (row: JsonObject): string[] | null => {
	if (!Array.isArray(row.dtxFiles)) return null;
	const ids = row.dtxFiles.map((chart) => idText(asObject(chart)?.id));
	return ids.every((id): id is string => id !== null) ? ids : null;
};

const chartsMatch = (actual: string[], expected: Set<string>): boolean => {
	const unique = new Set(actual);
	return (
		unique.size === actual.length &&
		unique.size === expected.size &&
		[...expected].every((id) => unique.has(id))
	);
};

const listKey = (expectation: Extract<ScenarioExpectation, { kind: 'list' }>): string =>
	`${expectation.field}:${expectation.ownerId ?? 'published'}`;

/**
 * Checks the branch response against the enumerated D1 rows. The old/new diff
 * alone would accept identical errors or identical omissions, so every list
 * must succeed and its count/IDs/charts must reconcile; the chart metadata
 * read keeps its documented per-field INTERNAL errors.
 */
const validateResponse = (
	scenario: ParityScenario,
	response: SchemaResponse,
	chartsById: Map<number, Set<string>>,
	seenLists: Map<string, Set<string>>
): string[] => {
	const problems: string[] = [];
	if (response.status !== 200) problems.push(`status ${response.status}`);
	const expectation = scenario.expectation;
	const data = dataObject(response);

	if (expectation.kind === 'list') {
		if (hasErrors(response)) problems.push('GraphQL errors');
		const payload = asObject(data?.[expectation.field]);
		if (!payload) {
			problems.push(`missing data.${expectation.field}`);
			return problems;
		}
		if (typeof payload.count !== 'number') {
			problems.push('missing count');
		} else if (payload.count !== expectation.expectedCount) {
			problems.push(`count ${payload.count} != expected ${expectation.expectedCount}`);
		}
		if (!Array.isArray(payload.data)) {
			problems.push('missing list rows');
			return problems;
		}
		const expected = new Set(expectation.expectedIds.map(String));
		const key = listKey(expectation);
		const seen = seenLists.get(key) ?? new Set<string>();
		seenLists.set(key, seen);
		for (const item of payload.data) {
			const row = asObject(item);
			const id = idText(row?.id);
			if (!row || !id) {
				problems.push('row without id');
				continue;
			}
			if (!expected.has(id)) problems.push(`unexpected id ${id}`);
			if (seen.has(id)) problems.push(`duplicate id ${id}`);
			else seen.add(id);
			const returnedCharts = chartIdsOf(row);
			const expectedCharts = chartsById.get(Number(id)) ?? new Set<string>();
			if (!returnedCharts || !chartsMatch(returnedCharts, expectedCharts)) {
				problems.push(`id ${id}: chart ids differ`);
			}
		}
		return problems;
	}

	if (expectation.kind === 'detail') {
		const errors = responseErrors(response);
		const simfile = asObject(data?.simfile);
		if (expectation.expectNull) {
			// Another owner's private row is denied either as a null row or the
			// scope-auth FORBIDDEN error; nothing else is acceptable.
			if (simfile !== null) problems.push('expected denied null simfile');
			if (errors.some((error) => errorCode(error) !== 'FORBIDDEN')) {
				problems.push('unexpected denial error');
			}
			return problems;
		}
		if (expectation.allowErrors) {
			// Missing inventory null-propagates through non-null fileSizeBytes/
			// fileEncoding; only that documented INTERNAL error is expected.
			const unexpected = errors.filter(
				(error) =>
					errorCode(error) !== 'INTERNAL' ||
					!errorText(error).startsWith('DTX chart file not found in R2')
			);
			if (unexpected.length > 0) problems.push('unexpected chart metadata error');
			if (errors.length > 0 && !simfile) return problems;
		} else if (errors.length > 0) {
			problems.push('GraphQL errors');
		}
		if (!simfile) {
			problems.push('missing simfile');
			return problems;
		}
		if (idText(simfile.id) !== String(expectation.simfileId)) {
			problems.push(`simfile id ${idText(simfile.id) ?? 'null'} != ${expectation.simfileId}`);
		}
		const returnedCharts = chartIdsOf(simfile);
		const expectedCharts =
			expectation.chartId == null
				? (chartsById.get(expectation.simfileId) ?? new Set<string>())
				: new Set([String(expectation.chartId)]);
		if (!returnedCharts || !chartsMatch(returnedCharts, expectedCharts)) {
			problems.push('chart ids differ');
		}
		return problems;
	}

	if (hasErrors(response)) problems.push('GraphQL errors');
	if (typeof data?.nextDisplayId !== 'number') problems.push('missing nextDisplayId');
	return problems;
};

/** Per-response trust checks plus complete coverage of every expected list ID. */
export const validateResponses = (
	scenarios: ParityScenario[],
	responses: SchemaResponse[],
	corpus: CorpusRow[]
): ParityFailure[] => {
	const chartsById = new Map(corpus.map((row) => [row.id, new Set(row.chartIds.map(String))]));
	const seenLists = new Map<string, Set<string>>();
	const listExpectations = new Map<string, { label: string; expectedIds: number[] }>();
	for (const scenario of scenarios) {
		if (scenario.expectation.kind === 'list') {
			listExpectations.set(listKey(scenario.expectation), {
				label: scenario.expectation.label,
				expectedIds: scenario.expectation.expectedIds
			});
		}
	}

	const failures: ParityFailure[] = [];
	for (const [index, scenario] of scenarios.entries()) {
		const response = responses[index];
		if (!response) continue;
		const problems = validateResponse(scenario, response, chartsById, seenLists);
		if (problems.length > 0) {
			failures.push({
				scenario: scenario.name,
				status: 'validation',
				firstDiff: [...new Set(problems)].join('; ')
			});
		}
	}
	for (const [key, expectation] of listExpectations) {
		const seen = seenLists.get(key) ?? new Set<string>();
		const missing = expectation.expectedIds.filter((id) => !seen.has(String(id)));
		if (missing.length > 0) {
			failures.push({
				scenario: expectation.label,
				status: 'incomplete',
				firstDiff: `${missing.length} expected id(s) missing`
			});
		}
	}
	return failures;
};

/**
 * Scenario pass/fail counts distinct scenario names (a single scenario can
 * fail both the diff and validation) and keeps all gate failures separate.
 */
export const summarizeScenarios = (
	scenarios: ParityScenario[],
	failures: ParityFailure[]
): ParityEvidence['scenarios'] => {
	const names = new Set(scenarios.map((scenario) => scenario.name));
	const failed = new Set(
		failures.filter((failure) => names.has(failure.scenario)).map((failure) => failure.scenario)
	);
	return {
		total: scenarios.length,
		passed: scenarios.length - failed.size,
		failed: failed.size,
		gateFailures: failures.length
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
	pageSize = 100,
	scoredIdsByOwner = {}
}: RunCorpusParityInput): Promise<ParityEvidence> => {
	const scenarios = buildScenarios(corpus, pageSize, scoredIdsByOwner);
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
	const branchChartRunners = new Map<number, ReturnType<typeof makeRunner>>();
	const baseChartRunners = new Map<number, ReturnType<typeof makeRunner>>();
	const chartRunner = (
		schema: GraphQLSchema,
		chartId: number | undefined,
		cache: Map<number, ReturnType<typeof makeRunner>>,
		unfiltered: ReturnType<typeof makeRunner>
	) => {
		if (chartId == null) return unfiltered;
		let runner = cache.get(chartId);
		if (!runner) {
			runner = makeRunner(schemaWithSimfileChartFilter(schema, chartId));
			cache.set(chartId, runner);
		}
		return runner;
	};
	const failures: ParityFailure[] = [];
	const branchResponses: SchemaResponse[] = [];

	for (const scenario of scenarios) {
		const chartId =
			scenario.expectation.kind === 'detail' ? scenario.expectation.chartId : undefined;
		let branch: SchemaResponse | undefined;
		let base: SchemaResponse | undefined;
		for (let attempt = 0; attempt <= R2_READ_RETRIES; attempt += 1) {
			activeSchema = 'branch';
			branch = await chartRunner(branchSchema, chartId, branchChartRunners, runBranch)(
				scenario.ownerId,
				scenario.query,
				env,
				db,
				wrappedBucket
			);
			activeSchema = 'base';
			base = await chartRunner(baseSchema, chartId, baseChartRunners, runBase)(
				scenario.ownerId,
				scenario.query,
				env,
				db,
				wrappedBucket
			);
			if (
				attempt === R2_READ_RETRIES ||
				(!hasTransientInfrastructureError(branch) && !hasTransientInfrastructureError(base))
			) {
				break;
			}
		}
		const finalBranch = branch!;
		const finalBase = base!;
		branchResponses.push(finalBranch);
		if (
			finalBranch.status !== finalBase.status ||
			!isDeepStrictEqual(finalBranch.body, finalBase.body)
		) {
			failures.push({
				scenario: scenario.name,
				status: `${finalBranch.status}/${finalBase.status}`,
				firstDiff: firstDiffPath(finalBranch.body, finalBase.body)
			});
		}
	}
	failures.push(...validateResponses(scenarios, branchResponses, corpus));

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
	const normalizedBranchSdl = normalizeBranchSdl(branchSdl);
	const sdlOnlyFileNameDiff = normalizedBranchSdl !== null && normalizedBranchSdl === baseSdl;
	if (!sdlOnlyFileNameDiff) {
		failures.push({ scenario: 'SDL', status: 'diff', firstDiff: '$.sdl' });
	}

	const ownerIds = [...new Set(corpus.map((row) => row.userId))].sort();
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
		scenarios: summarizeScenarios(scenarios, failures),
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
			.prepare(
				`SELECT s.id, s.user_id, s.is_published, d.id AS chart_id,
					CASE WHEN d.r2_key IS NOT NULL AND o.key IS NOT NULL THEN 1 ELSE 0 END AS chart_present
				 FROM simfiles s
				 LEFT JOIN dtx_files d ON d.simfile_id = s.id
				 LEFT JOIN simfile_objects o ON o.simfile_id = s.id AND o.key = d.r2_key
				 ORDER BY s.id, d.id`
			)
			.all<{
				id: number;
				user_id: string;
				is_published: number;
				chart_id: number | null;
				chart_present: number;
			}>();
		const corpusById = new Map<number, CorpusRow>();
		for (const row of results) {
			const entry = corpusById.get(row.id) ?? {
				id: row.id,
				userId: row.user_id,
				isPublished: row.is_published,
				chartIds: [],
				presentChartIds: []
			};
			if (row.chart_id != null) entry.chartIds.push(row.chart_id);
			if (row.chart_id != null && row.chart_present === 1)
				entry.presentChartIds?.push(row.chart_id);
			corpusById.set(row.id, entry);
		}
		const corpus = [...corpusById.values()];
		const scoringUsers = await db
			.prepare('SELECT DISTINCT user_id FROM chart_scores ORDER BY user_id')
			.all<{ user_id: string }>();
		const visibleScores = await db
			.prepare(
				`SELECT cs.user_id AS user_id, d.simfile_id AS simfile_id
				 FROM chart_scores cs
				 INNER JOIN dtx_files d ON d.id = cs.chart_id
				 INNER JOIN simfiles s ON s.id = d.simfile_id
				 WHERE s.is_published = 1 OR s.user_id = cs.user_id
				 GROUP BY cs.user_id, d.simfile_id
				 ORDER BY cs.user_id, d.simfile_id`
			)
			.all<{ user_id: string; simfile_id: number }>();
		const scoredIdsByOwner = buildScoredIdsByOwner(scoringUsers.results, visibleScores.results);
		const { schema: branchSchema } = await import(
			join(fileURLToPath(packageRoot), 'src/schema/index.ts')
		);
		// The baseline checkout has its own node_modules. Route its graphql
		// imports to this checkout's copy so both schemas share one GraphQL
		// module instance; two installed copies cannot be printed or executed
		// across realms.
		const baseGraphqlUrl = pathToFileURL(
			createRequire(fileURLToPath(new URL('package.json', packageRoot))).resolve('graphql')
		).href;
		// Node realpaths module URLs, so accept the symlinked and resolved roots
		// (for example macOS /tmp).
		const baseUrls = [
			`${pathToFileURL(baseRoot).href}/`,
			`${pathToFileURL(realpathSync(baseRoot)).href}/`
		];
		const graphqlHook = registerHooks({
			resolve(specifier, context, nextResolve) {
				const parent = context.parentURL;
				if (
					specifier === 'graphql' &&
					parent &&
					baseUrls.some((url) => parent.startsWith(url))
				) {
					return { url: baseGraphqlUrl, shortCircuit: true };
				}
				return nextResolve(specifier, context);
			}
		});
		let baseSchema: GraphQLSchema;
		try {
			({ schema: baseSchema } = await import(
				join(baseRoot, 'packages/dtx-api/src/schema/index.ts')
			));
		} finally {
			graphqlHook.deregister();
		}
		const evidence = await runCorpusParity({
			environment: parsed.env,
			baseRoot,
			branchSchema,
			baseSchema,
			corpus,
			db,
			bucket,
			pageSize: parsed.pageSize,
			scoredIdsByOwner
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
	process.exitCode = result.exitCode;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main(process.argv.slice(2));
}
