import {
	graphql,
	GraphQLInt,
	GraphQLList,
	GraphQLNonNull,
	GraphQLObjectType,
	GraphQLSchema,
	GraphQLString
} from 'graphql';
import { describe, expect, it } from 'vitest';
import type { R2Bucket } from '@cloudflare/workers-types';
import { schema as apiSchema } from '../schema';
import {
	buildScenarios,
	buildScoredIdsByOwner,
	hashOwner,
	hasTransientInfrastructureError,
	normalizeBranchSdl,
	schemaWithSimfileChartFilter,
	summarizeScenarios,
	validateResponses,
	wrapReadOnlyBucket,
	type CorpusRow,
	type ParityFailure,
	type ParityScenario,
	type SchemaResponse
} from './parity-catalog-corpus';

const corpus: CorpusRow[] = [
	{ id: 1001, userId: 'owner-a', isPublished: 1, chartIds: [1, 2] },
	{ id: 1002, userId: 'owner-a', isPublished: 1, chartIds: [3] }
];
const scoredIds = [1001, 1002];

type FakeOptions = {
	/** Both schemas omit this simfile from every list, while keeping the count. */
	dropSimfileId?: number;
	/** Both schemas return the same GraphQL error for every list query. */
	listErrors?: boolean;
	/** Both schemas return the same nullable chart metadata error. */
	chartMetaErrors?: boolean;
	/** Both schemas omit this chart ID from every returned simfile. */
	dropChartId?: number;
};

const simfileJson = (row: CorpusRow, options: FakeOptions) => ({
	id: String(row.id),
	dtxFiles: row.chartIds
		.filter((chartId) => chartId !== options.dropChartId)
		.map((chartId) => ({ id: String(chartId) }))
});

/** Builds the responses both sides would return for the fake corpus. */
const makeResponses = (
	scenarios: ParityScenario[],
	options: FakeOptions = {}
): SchemaResponse[] => {
	const byId = new Map(corpus.map((row) => [row.id, row]));
	return scenarios.map((scenario) => {
		const expectation = scenario.expectation;
		if (expectation.kind === 'list') {
			if (options.listErrors) {
				return {
					status: 200,
					body: {
						errors: [{ message: 'INTERNAL: list unavailable' }],
						data: { [expectation.field]: null }
					}
				};
			}
			return {
				status: 200,
				body: {
					data: {
						[expectation.field]: {
							count: expectation.expectedCount,
							data: expectation.expectedIds
								.filter((id) => id !== options.dropSimfileId)
								.map((id) => simfileJson(byId.get(id)!, options))
						}
					}
				}
			};
		}
		if (expectation.kind === 'detail') {
			if (expectation.expectNull) return { status: 200, body: { data: { simfile: null } } };
			if (expectation.allowErrors && options.chartMetaErrors) {
				// Missing inventory null-propagates through the non-null
				// fileSizeBytes/fileEncoding fields.
				return {
					status: 200,
					body: {
						data: { simfile: null },
						errors: [
							{
								message: 'DTX chart file not found in R2',
								extensions: { code: 'INTERNAL' },
								path: ['simfile', 'dtxFiles', 0, 'fileSizeBytes']
							}
						]
					}
				};
			}
			return {
				status: 200,
				body: { data: { simfile: simfileJson(byId.get(expectation.simfileId)!, options) } }
			};
		}
		return { status: 200, body: { data: { nextDisplayId: 1 } } };
	});
};

// The same response array stands for both sides in every case below: the
// old-schema JSON diff is empty, so only these reconciliation checks fail them.
const run = (options: FakeOptions = {}) => {
	const scenarios = buildScenarios(corpus, 100, { 'owner-a': scoredIds });
	return {
		scenarios,
		failures: validateResponses(scenarios, makeResponses(scenarios, options), corpus)
	};
};

describe('read-only R2 wrapper', () => {
	it('normalizes get body methods from cached bytes', async () => {
		const sourceKey = '42/chart.dtx';
		const text = '{"ok":true}';
		const bytes = new TextEncoder().encode(text).buffer;
		const source = {
			key: sourceKey,
			body: null,
			arrayBuffer: () => Promise.resolve(bytes.slice(0))
		};
		const bucket = { get: async () => source } as unknown as R2Bucket;
		const wrapped = wrapReadOnlyBucket(bucket, { branch: {}, base: {} }, () => 'branch');

		const result = await wrapped.get(sourceKey);

		expect(result).not.toBeNull();
		await expect(result!.arrayBuffer()).resolves.toBeInstanceOf(ArrayBuffer);
		await expect(result!.text()).resolves.toBe(text);
		await expect(result!.json()).resolves.toEqual({ ok: true });
		await expect(result!.blob()).resolves.toBeInstanceOf(Blob);
	});

	it('deduplicates repeated frozen reads while counting logical calls', async () => {
		const bytes = new TextEncoder().encode('chart').buffer;
		let getCalls = 0;
		let listCalls = 0;
		const bucket = {
			get: async () => {
				getCalls += 1;
				return {
					key: '42/chart.dtx',
					body: null,
					arrayBuffer: () => Promise.resolve(bytes.slice(0))
				};
			},
			list: async () => {
				listCalls += 1;
				return { objects: [], truncated: false, cursor: '' };
			}
		} as unknown as R2Bucket;
		const counters = { branch: {}, base: {} };
		const wrapped = wrapReadOnlyBucket(bucket, counters, () => 'branch');

		await wrapped.get('42/chart.dtx');
		await wrapped.get('42/chart.dtx');
		await wrapped.list({ prefix: '42/' });
		await wrapped.list({ prefix: '42/' });

		expect(getCalls).toBe(1);
		expect(listCalls).toBe(1);
		expect(counters.branch).toEqual({ get: 2, list: 2 });
	});

	it('limits remote concurrency and retries transient reads', async () => {
		const bytes = new TextEncoder().encode('chart').buffer;
		let openGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		let attempts = 0;
		let running = 0;
		let maxRunning = 0;
		const bucket = {
			get: async (key: string) => {
				attempts += 1;
				const attempt = attempts;
				running += 1;
				maxRunning = Math.max(maxRunning, running);
				await gate;
				running -= 1;
				if (attempt === 1) throw new TypeError('fetch failed');
				return { key, body: null, arrayBuffer: () => Promise.resolve(bytes.slice(0)) };
			}
		} as unknown as R2Bucket;
		const counters = { branch: {}, base: {} };
		const wrapped = wrapReadOnlyBucket(bucket, counters, () => 'branch');

		const reads = Array.from({ length: 20 }, (_, index) => wrapped.get(`${index}/chart.dtx`));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(running).toBe(8);
		openGate();
		await Promise.all(reads);

		expect(maxRunning).toBe(8);
		expect(attempts).toBe(21);
		expect(counters.branch).toEqual({ get: 20 });
	});
});

describe('parity response trust', () => {
	it('detects transient infrastructure errors without matching semantic errors', () => {
		expect(
			hasTransientInfrastructureError({
				status: 200,
				body: { errors: [{ message: 'Failed query: select count(*) from simfiles' }] }
			})
		).toBe(true);
		expect(
			hasTransientInfrastructureError({
				status: 200,
				body: { errors: [{ message: 'fetch failed' }] }
			})
		).toBe(true);
		expect(
			hasTransientInfrastructureError({
				status: 200,
				body: { errors: [{ message: 'DTX chart file not found in R2' }] }
			})
		).toBe(false);
	});

	it('accepts complete successful lists and details', () => {
		const { scenarios, failures } = run();

		expect(scenarios).toHaveLength(10);
		expect(failures).toEqual([]);
	});

	it('keeps the separately-probed chart metadata errors expected', () => {
		expect(run({ chartMetaErrors: true }).failures).toEqual([]);
	});

	it('rejects an unrelated error on the chart metadata probe', () => {
		const { scenarios } = run();
		const responses = makeResponses(scenarios);
		const index = scenarios.findIndex(
			(scenario) => scenario.name === 'detail 1001 owner chart meta'
		);
		responses[index] = {
			status: 200,
			body: {
				data: { simfile: null },
				errors: [{ message: 'D1 unavailable', extensions: { code: 'INTERNAL' } }]
			}
		};
		const failures = validateResponses(scenarios, responses, corpus);

		expect(
			failures.some(
				(failure) =>
					failure.scenario === 'detail 1001 owner chart meta' &&
					failure.firstDiff.includes('unexpected chart metadata error')
			)
		).toBe(true);
	});

	it('fails an identical list error on both schemas instead of passing it', () => {
		const { failures } = run({ listErrors: true });
		const failed = failures.map((failure) => failure.scenario);

		expect(failed).toContain('PUBLISHED list page 1');
		expect(failed).toContain(`MINE ${hashOwner('owner-a')} page 1`);
		expect(failed).toContain(`myScoredSimfiles ${hashOwner('owner-a')} page 1`);
		expect(
			failures.some(
				(failure) =>
					failure.scenario === 'PUBLISHED list page 1' &&
					failure.firstDiff.includes('GraphQL errors')
			)
		).toBe(true);
	});

	it('fails when both schemas drop the same enumerated row', () => {
		const { failures } = run({ dropSimfileId: 1002 });

		expect(failures).toContainEqual({
			scenario: 'PUBLISHED list',
			status: 'incomplete',
			firstDiff: '1 expected id(s) missing'
		});
	});

	it('fails when both schemas drop the same enumerated chart', () => {
		const { failures } = run({ dropChartId: 2 });

		expect(
			failures.some(
				(failure) =>
					failure.scenario === 'PUBLISHED list page 1' &&
					failure.firstDiff.includes('id 1001: chart ids differ')
			)
		).toBe(true);
	});

	it('requests scored lists for scorers who own no simfile', () => {
		const scenarios = buildScenarios(corpus, 100, {
			'owner-a': [1001],
			'viewer-b': [1002]
		});
		const scorerScenario = scenarios.find(
			(scenario) => scenario.name === `myScoredSimfiles ${hashOwner('viewer-b')} page 1`
		);

		expect(scorerScenario?.ownerId).toBe('viewer-b');
		expect(scorerScenario?.expectation).toMatchObject({
			kind: 'list',
			field: 'myScoredSimfiles',
			expectedIds: [1002],
			expectedCount: 1
		});
		expect(validateResponses(scenarios, makeResponses(scenarios), corpus)).toEqual([]);
	});

	it('covers a scorer whose only scored simfile is unpublished', () => {
		// viewer-c has a score row, but it is on another owner's unpublished
		// simfile, so the visible-ID query returns nothing for them.
		const scored = buildScoredIdsByOwner(
			[{ user_id: 'owner-a' }, { user_id: 'viewer-c' }],
			[{ user_id: 'owner-a', simfile_id: 1001 }]
		);
		expect(scored['viewer-c']).toEqual([]);

		const scenarios = buildScenarios(corpus, 100, scored);
		const scorerScenario = scenarios.find(
			(scenario) => scenario.name === `myScoredSimfiles ${hashOwner('viewer-c')} page 1`
		);
		expect(scorerScenario?.expectation).toMatchObject({
			kind: 'list',
			field: 'myScoredSimfiles',
			expectedIds: [],
			expectedCount: 0
		});
		expect(validateResponses(scenarios, makeResponses(scenarios), corpus)).toEqual([]);
	});

	it('counts distinct failed scenarios separately from gate failures', () => {
		const scenario: ParityScenario = {
			name: 'scenario one',
			ownerId: null,
			query: '{ nextDisplayId }',
			expectation: { kind: 'scalar' }
		};
		const passing: ParityScenario = {
			name: 'scenario two',
			ownerId: null,
			query: '{ nextDisplayId }',
			expectation: { kind: 'scalar' }
		};
		const failures: ParityFailure[] = [
			{ scenario: 'scenario one', status: '200/500', firstDiff: '$.data' },
			{ scenario: 'scenario one', status: 'validation', firstDiff: 'GraphQL errors' },
			{
				scenario: 'PUBLISHED list',
				status: 'incomplete',
				firstDiff: '1 expected id(s) missing'
			}
		];

		expect(summarizeScenarios([scenario, passing], failures)).toEqual({
			total: 2,
			passed: 1,
			failed: 1,
			gateFailures: 3
		});
	});

	it('accepts a FORBIDDEN other-owner denial but rejects a leaked row', () => {
		const privateRow: CorpusRow = { id: 9, userId: 'owner-a', isPublished: 0, chartIds: [] };
		const scenario: ParityScenario = {
			name: 'detail 9 other-owner inventory',
			ownerId: 'owner-b',
			query: '{ simfile(id: "9") { id } }',
			expectation: { kind: 'detail', simfileId: 9, expectNull: true, allowErrors: false }
		};
		const denial: SchemaResponse = {
			status: 200,
			body: {
				data: { simfile: null },
				errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }]
			}
		};
		expect(validateResponses([scenario], [denial], [privateRow])).toEqual([]);
		expect(
			validateResponses(
				[scenario],
				[{ status: 200, body: { data: { simfile: { id: '9', dtxFiles: [] } } } }],
				[privateRow]
			)
		).toContainEqual({
			scenario: 'detail 9 other-owner inventory',
			status: 'validation',
			firstDiff: 'expected denied null simfile'
		});
	});
});

describe('parity scenario coverage and SDL exception', () => {
	it('adds an anonymous denial probe for every unpublished detail, even with one owner', () => {
		const privateRow: CorpusRow = { id: 9, userId: 'owner-a', isPublished: 0, chartIds: [] };
		const scenarios = buildScenarios([privateRow], 100);
		const anonymous = scenarios.find(
			(scenario) => scenario.name === 'detail 9 anonymous denial'
		);

		expect(anonymous?.ownerId).toBeNull();
		expect(anonymous?.expectation).toMatchObject({
			kind: 'detail',
			simfileId: 9,
			expectNull: true
		});
	});

	it('adds isolated metadata probes only for charts with present inventory objects', () => {
		const row: CorpusRow = {
			id: 9,
			userId: 'owner-a',
			isPublished: 1,
			chartIds: [1, 2],
			presentChartIds: [2]
		};
		const scenarios = buildScenarios([row], 100);
		const isolated = scenarios.find(
			(scenario) => scenario.name === 'detail 9 chart 2 metadata'
		);

		expect(isolated?.expectation).toMatchObject({
			kind: 'detail',
			simfileId: 9,
			chartId: 2,
			allowErrors: false
		});
		expect(scenarios.some((scenario) => scenario.name === 'detail 9 chart 1 metadata')).toBe(
			false
		);
	});

	it('builds the isolated metadata schema from the real API schema', () => {
		const filtered = schemaWithSimfileChartFilter(apiSchema, 2);

		expect(filtered.getQueryType()?.getFields().simfile).toBeDefined();
	});

	it('isolates a present chart from a missing sibling so divergent sizes remain comparable', async () => {
		const builtIndexes: number[] = [];
		const makeSchema = (presentSize: number) => {
			const DtxFileType = new GraphQLObjectType({
				name: 'DtxFile',
				fields: {
					id: { type: GraphQLString },
					fileSizeBytes: {
						type: new GraphQLNonNull(GraphQLInt),
						resolve: (file: { missing?: boolean; size?: number }) => {
							if (file.missing) throw new Error('DTX chart file not found in R2');
							return file.size;
						}
					}
				}
			});
			const SimfileType = new GraphQLObjectType({
				name: 'Simfile',
				fields: {
					id: { type: GraphQLString },
					dtxFiles: {
						type: new GraphQLList(DtxFileType),
						resolve: (row: {
							dtx_files: { id: number; missing?: boolean; size?: number }[];
						}) =>
							row.dtx_files.map((file, index) => {
								builtIndexes.push(index);
								return { ...file, index };
							})
					}
				}
			});
			return new GraphQLSchema({
				query: new GraphQLObjectType({
					name: 'Query',
					fields: {
						simfile: {
							type: SimfileType,
							resolve: () => ({
								id: '9',
								dtx_files: [
									{ id: 1, missing: true },
									{ id: 2, size: presentSize }
								]
							})
						}
					}
				})
			});
		};
		const query = '{ simfile { id dtxFiles { id fileSizeBytes } } }';

		const branch = await graphql({
			schema: schemaWithSimfileChartFilter(makeSchema(200), 2),
			source: query
		});
		const base = await graphql({
			schema: schemaWithSimfileChartFilter(makeSchema(201), 2),
			source: query
		});

		expect(branch.errors).toBeUndefined();
		expect(base.errors).toBeUndefined();
		expect(branch.data?.simfile).toEqual({
			id: '9',
			dtxFiles: [{ id: '2', fileSizeBytes: 200 }]
		});
		expect(base.data?.simfile).toEqual({
			id: '9',
			dtxFiles: [{ id: '2', fileSizeBytes: 201 }]
		});
		expect(builtIndexes).toEqual([0, 1, 0, 1]);
	});

	it('removes fileName only from DtxFileInput and requires that exact addition', () => {
		const base = 'type DtxFile {\n  id: ID!\n}\n\ninput DtxFileInput {\n  label: String!\n}\n';
		const branch = base.replace(
			'input DtxFileInput {\n',
			'input DtxFileInput {\n  fileName: String!\n'
		);

		expect(normalizeBranchSdl(branch)).toBe(base);
		expect(normalizeBranchSdl(base)).toBeNull();

		const wrongOutputType = branch.replace(
			'type DtxFile {\n',
			'type DtxFile {\n  fileName: String!\n'
		);
		expect(normalizeBranchSdl(wrongOutputType)).not.toBe(base);
	});
});
