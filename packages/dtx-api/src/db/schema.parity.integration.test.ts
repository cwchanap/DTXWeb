// @vitest-environment node
//
// Focused parity test between the Drizzle SQLite schema and the actual DDL
// produced by applying every numbered migration to a real Miniflare D1.
// Historical migrations are immutable, so comparing a drizzle-kit no-op alone
// would not catch drift from the live constraint/index set.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getTableConfig, SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import type { D1Database } from '@cloudflare/workers-types';
import { chartScores, dtxFiles, scores, simfiles, userProfiles } from './schema';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');
const dialect = new SQLiteSyncDialect();

let mf: Miniflare;
let db: D1Database;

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

	const migrations = readdirSync(MIGRATIONS_DIR)
		.filter((fileName) => /^\d{4}_.+\.sql$/.test(fileName))
		.sort()
		.flatMap((fileName) =>
			readFileSync(join(MIGRATIONS_DIR, fileName), 'utf8')
				.split('\n')
				.filter((line) => !line.trim().startsWith('--'))
				.join('\n')
				.split(';')
				.map((statement) => statement.trim())
				.filter((statement) => statement.length > 0)
		);
	await db.batch(migrations.map((statement) => db.prepare(statement)));
});

afterAll(async () => {
	await mf.dispose();
});

const normalizeFragment = (fragment: string): string =>
	fragment
		.toLowerCase()
		.replace(/"[a-z_]+"\./g, '')
		.replace(/["`]/g, '')
		.replace(/\s+/g, ' ')
		.replace(/\s*,\s*/g, ',')
		.replace(/\s*([()])\s*/g, '$1')
		.replace(
			/\s*(>=|<=|!=|<>|=|<|>|\bAND\b|\bOR\b|\bIN\b|IS NULL|IS NOT NULL)\s*/gi,
			(_, op) => {
				const upper = op.toUpperCase();
				if (
					upper === 'AND' ||
					upper === 'OR' ||
					upper === 'IN' ||
					upper === 'IS NULL' ||
					upper === 'IS NOT NULL'
				) {
					return ` ${upper} `;
				}
				return op;
			}
		)
		.trim();

// SQLite CHECK expressions compare string literals case-sensitively, so keep
// quoted literals verbatim while normalizing the surrounding SQL syntax.
const normalize = (expr: string): string =>
	expr
		.split(/('(?:[^']|'')*')/)
		.map((part, index) => (index % 2 === 1 ? part : normalizeFragment(part)))
		.join('')
		.trim();

const parseChecks = (sql: string): string[] => {
	const checks: string[] = [];
	const checkRegex = /\bCHECK\s*\(/gi;
	let match;
	while ((match = checkRegex.exec(sql)) !== null) {
		const start = match.index + match[0].length - 1;
		let depth = 0;
		let end = -1;
		let quote: string | null = null;
		for (let i = start; i < sql.length; i++) {
			const char = sql[i];
			if (quote) {
				if (char === quote && sql[i - 1] !== '\\') quote = null;
				continue;
			}
			if (char === "'" || char === '"') {
				quote = char;
				continue;
			}
			if (char === '(') depth++;
			if (char === ')') {
				depth--;
				if (depth === 0) {
					end = i;
					break;
				}
			}
		}
		if (end !== -1) checks.push(normalize(sql.slice(start + 1, end)));
	}
	return checks.sort();
};

const schemaChecks = (table: Parameters<typeof getTableConfig>[0]): string[] =>
	getTableConfig(table)
		.checks.map((check) => normalize(dialect.sqlToQuery(check.value).sql))
		.sort();

const liveTableSql = async (table: string): Promise<string> => {
	const row = await db
		.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
		.bind(table)
		.first<{ sql: string }>();
	if (!row) throw new Error(`Missing migrated table: ${table}`);
	return row.sql;
};

const liveIndexes = async (table: string) => {
	const { results } = await db
		.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
		.bind(table)
		.all<{ name: string; sql: string }>();
	const indexes = new Map<string, { unique: boolean; columns: string; where: string }>();
	for (const row of results ?? []) {
		if (!row.sql) continue;
		const unique = /^CREATE\s+UNIQUE\s+INDEX/i.test(row.sql);
		const body = row.sql.slice(row.sql.indexOf(' ON ') + 4);
		const columns = body.slice(body.indexOf('(') + 1, body.lastIndexOf(')'));
		const whereIndex = row.sql.toUpperCase().lastIndexOf(' WHERE ');
		indexes.set(row.name, {
			unique,
			columns: normalize(columns),
			where: whereIndex === -1 ? '' : normalize(row.sql.slice(whereIndex + 7))
		});
	}
	return indexes;
};

const schemaIndexes = (table: Parameters<typeof getTableConfig>[0]) => {
	const indexes = new Map<string, { unique: boolean; columns: string; where: string }>();
	for (const index of getTableConfig(table).indexes) {
		indexes.set(index.config.name, {
			unique: index.config.unique,
			columns: normalize(
				index.config.columns
					.map((column) => ('name' in column ? column.name : ''))
					.join(',')
			),
			where: index.config.where ? normalize(dialect.sqlToQuery(index.config.where).sql) : ''
		});
	}
	return indexes;
};

describe('migrated schema parity: chart_scores', () => {
	it('CHECK constraints match the Drizzle schema', async () => {
		expect(parseChecks(await liveTableSql('chart_scores'))).toEqual(schemaChecks(chartScores));
	});

	it('indexes match the Drizzle schema', async () => {
		expect(await liveIndexes('chart_scores')).toEqual(schemaIndexes(chartScores));
	});
});

describe('migrated schema parity: scores', () => {
	it('CHECK constraints match the Drizzle schema', async () => {
		expect(parseChecks(await liveTableSql('scores'))).toEqual(schemaChecks(scores));
	});

	it('indexes match the Drizzle schema, including partial predicates', async () => {
		expect(await liveIndexes('scores')).toEqual(schemaIndexes(scores));
	});
});

describe('migrated schema parity: simfiles, dtx_files and user_profiles indexes', () => {
	it('simfiles indexes match the Drizzle schema', async () => {
		expect(await liveIndexes('simfiles')).toEqual(schemaIndexes(simfiles));
	});

	it('dtx_files indexes match the Drizzle schema', async () => {
		expect(await liveIndexes('dtx_files')).toEqual(schemaIndexes(dtxFiles));
	});

	it('user_profiles enforces a unique user_id in both the migration and the schema', async () => {
		// 0001 declares the uniqueness inline, which SQLite stores as an
		// autoindex rather than a named index; compare uniqueness semantically.
		const { results } = await db
			.prepare('PRAGMA index_list(user_profiles)')
			.all<{ name: string; unique: number }>();
		const uniqueIndexes: string[][] = [];
		for (const index of results ?? []) {
			if (index.unique !== 1) continue;
			const columns = await db
				.prepare('SELECT name FROM pragma_index_info(?)')
				.bind(index.name)
				.all<{ name: string }>();
			uniqueIndexes.push((columns.results ?? []).map((column) => column.name));
		}
		expect(uniqueIndexes).toContainEqual(['user_id']);

		const schemaUniqueIndexes = getTableConfig(userProfiles)
			.indexes.filter((index) => index.config.unique)
			.map((index) =>
				index.config.columns.map((column) => ('name' in column ? column.name : ''))
			);
		expect(schemaUniqueIndexes).toContainEqual(['user_id']);
	});
});
