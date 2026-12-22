// Verifies the app-only drizzle-kit snapshot (drizzle-app/) is in sync with
// src/db/schema.ts and that every published additive Wrangler migration is
// exactly the generated additive SQL. The baseline 0000 SQL is generation
// metadata only and is never applied; Wrangler remains the sole applier of
// d1-migrations.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(fileURLToPath(new URL('..', import.meta.url)), '..');
const outDir = join(packageDir, 'drizzle-app');
const publishedDir = join(packageDir, 'd1-migrations');

/**
 * Explicit generated-prefix -> published-filename mapping. Every generated
 * additive migration needs exactly one entry here, and every entry needs
 * exactly one generated file and one published file whose normalized
 * statements are identical. Extend this table (never edit old numbered
 * SQL) when a later schema change generates another additive pair.
 */
export const MIGRATION_MAPPING: { generatedPrefix: string; publishedFile: string }[] = [
	{ generatedPrefix: '0001_', publishedFile: '0009_simfile_inventory.sql' },
	{ generatedPrefix: '0002_', publishedFile: '0010_drive_backup_linkage.sql' },
	{ generatedPrefix: '0003_', publishedFile: '0011_drive_publications.sql' }
];

/**
 * Historical published migrations that predate the mapping table. These
 * are the ONLY exempt published files: every later numbered Wrangler SQL
 * file must appear exactly once in MIGRATION_MAPPING.
 */
export const BASELINE_PUBLISHED_FILES: ReadonlySet<string> = new Set([
	'0001_initial_schema.sql',
	'0002_scores.sql',
	'0003_chart_scores_user_updated_index.sql',
	'0004_normalize_legacy_dtx_file_levels.sql',
	'0005_fix_level_decoding_formula.sql',
	'0006_google_drive_file_id.sql',
	'0007_score_semantics.sql',
	'0008_better_auth.sql'
]);

/**
 * Published SQL files with no mapping entry (and not an exempt historical
 * baseline). Wrangler discovers every top-level `*.sql` file in the
 * migrations directory — not just `NNNN_*.sql` — so ANY `.sql` file that
 * is neither a mapped published migration nor an exempt baseline must
 * fail the check instead of being applied uninspected.
 */
export const findUnmappedPublishedMigrations = (publishedFiles: string[]): string[] => {
	const mappedPublished = new Set(MIGRATION_MAPPING.map((entry) => entry.publishedFile));
	return publishedFiles
		.filter((name) => /\.sql$/i.test(name))
		.filter((name) => !BASELINE_PUBLISHED_FILES.has(name) && !mappedPublished.has(name))
		.sort();
};

class CheckFailure extends Error {}

const fail = (message: string): never => {
	throw new CheckFailure(message);
};

const toStatements = (sql: string): string[] =>
	sql
		.split('\n')
		.filter((line) => !line.trim().startsWith('--'))
		.join('\n')
		.replaceAll('--> statement-breakpoint', '')
		.split(';')
		.map((statement) => statement.trim())
		.filter((statement) => statement.length > 0);

const readMeta = (dir: string): Record<string, string> =>
	Object.fromEntries(
		readdirSync(dir)
			.sort()
			.map((name) => [name, readFileSync(join(dir, name), 'utf8')])
	);

/**
 * Generic strict-additive allowlist for every published additive migration:
 * CREATE TABLE, CREATE [UNIQUE] INDEX, and ALTER TABLE ... ADD [COLUMN]
 * with exactly one bare nullable typed column (no NOT NULL, DEFAULT, or
 * any other modifier). Anything else is rejected.
 */
const BARENullableColumn =
	/^ALTER TABLE `[^`]+` ADD (?:COLUMN )?`[^`]+` [a-z][a-z0-9]*(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?$/i;

const validateAdditive = (statements: string[], publishedFile: string): void => {
	if (statements.length === 0) fail(`${publishedFile} contains no statements`);
	for (const statement of statements) {
		if (/^CREATE TABLE `[^`]+` \(/i.test(statement)) continue;
		if (/^CREATE (?:UNIQUE )?INDEX `[^`]+` ON `[^`]+` \(/i.test(statement)) continue;
		if (BARENullableColumn.test(statement)) continue;
		fail(`${publishedFile} is not strictly additive; rejected statement: ${statement}`);
	}
};

const run = (): void => {
	// 1. Regenerate against a copy of the committed snapshot. Any new .sql file
	// or meta change means the schema and the committed snapshot have drifted.
	// drizzle-kit resolves `out` relative to cwd, so the scratch folder lives in
	// the package (cleaned up in finally) rather than an absolute temp path.
	const tempName = `.migrations-check-${process.pid}`;
	const tempDir = join(packageDir, tempName);
	try {
		mkdirSync(tempDir, { recursive: true });
		cpSync(join(outDir, 'meta'), join(tempDir, 'meta'), { recursive: true });
		const configPath = join(tempDir, 'drizzle.config.ts');
		writeFileSync(
			configPath,
			`export default ${JSON.stringify({
				dialect: 'sqlite',
				schema: './src/db/schema.ts',
				out: `./${tempName}`
			})};\n`
		);

		const generated = spawnSync('bunx', ['drizzle-kit', 'generate', '--config', configPath], {
			cwd: packageDir,
			encoding: 'utf8'
		});
		if (generated.status !== 0) {
			console.error(generated.stdout, generated.stderr);
			fail('drizzle-kit generate failed');
		}

		const newSqlFiles = readdirSync(tempDir).filter((name) => name.endsWith('.sql'));
		if (newSqlFiles.length > 0) {
			fail(`schema drift: drizzle-kit generated ${newSqlFiles.join(', ')}`);
		}
		if (
			JSON.stringify(readMeta(join(tempDir, 'meta'))) !==
			JSON.stringify(readMeta(join(outDir, 'meta')))
		) {
			fail('schema drift: drizzle-kit rewrote the app snapshot metadata');
		}
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}

	// 2. Every generated migration must be mapped exactly once: one baseline
	// (0000, generation metadata only) plus one mapping entry per additive
	// generated file, each with its published Wrangler file present and
	// statement-identical. No missing or unmapped pair is allowed.
	const generatedSqlFiles = readdirSync(outDir)
		.filter((name) => /^\d{4}_.+\.sql$/.test(name))
		.sort();
	const baselineFiles = generatedSqlFiles.filter((name) => /^0000_/.test(name));
	if (baselineFiles.length !== 1) {
		fail(
			`expected exactly one generated baseline migration, found ${baselineFiles.join(', ') || 'none'}`
		);
	}
	const mappedPrefixes = new Set<string>();
	const mappedPublished = new Set<string>();
	for (const { generatedPrefix, publishedFile } of MIGRATION_MAPPING) {
		if (mappedPrefixes.has(generatedPrefix)) {
			fail(`duplicate mapping for generated prefix ${generatedPrefix}`);
		}
		if (mappedPublished.has(publishedFile)) {
			fail(`duplicate mapping for published file ${publishedFile}`);
		}
		mappedPrefixes.add(generatedPrefix);
		mappedPublished.add(publishedFile);

		const matches = generatedSqlFiles.filter((name) => name.startsWith(generatedPrefix));
		if (matches.length !== 1) {
			fail(
				`expected exactly one generated migration for prefix ${generatedPrefix}, found ${matches.join(', ') || 'none'}`
			);
		}
		const publishedPath = join(publishedDir, publishedFile);
		let publishedSql: string;
		try {
			publishedSql = readFileSync(publishedPath, 'utf8');
		} catch {
			fail(`mapped published migration is missing: ${publishedFile}`);
		}
		const generatedStatements = toStatements(readFileSync(join(outDir, matches[0]), 'utf8'));
		const publishedStatements = toStatements(publishedSql!);
		if (JSON.stringify(generatedStatements) !== JSON.stringify(publishedStatements)) {
			fail(`published ${publishedFile} does not match the generated SQL (${matches[0]})`);
		}
		// 3. The published migration must stay strictly additive.
		validateAdditive(publishedStatements, publishedFile);
		console.log(`PASS published ${publishedFile} matches generated SQL and is additive`);
	}
	const unmappedFiles = generatedSqlFiles.filter(
		(name) =>
			!/^0000_/.test(name) && ![...mappedPrefixes].some((prefix) => name.startsWith(prefix))
	);
	if (unmappedFiles.length > 0) {
		fail(`unpublished generated migration(s): ${unmappedFiles.join(', ')}`);
	}

	// Symmetric direction: every later published Wrangler migration must
	// be mapped (historical baselines above are explicitly exempt).
	const publishedFiles = readdirSync(publishedDir)
		.filter((name) => /\.sql$/i.test(name))
		.sort();
	const unmappedPublished = findUnmappedPublishedMigrations(publishedFiles);
	if (unmappedPublished.length > 0) {
		fail(`unmapped published migration(s): ${unmappedPublished.join(', ')}`);
	}
};

// Run only as a script (`bun run src/scripts/check-migrations.ts`), so unit
// tests can import the pure mapping helpers without triggering a full check.
const entryArg = process.argv[1] ?? '';
const isMainEntry =
	(import.meta as { main?: boolean }).main === true ||
	/(^|[\\/])check-migrations\.ts$/.test(entryArg);

if (isMainEntry) {
	try {
		run();
		console.log('PASS app snapshot matches src/db/schema.ts (no generated migration)');
	} catch (error) {
		if (error instanceof CheckFailure) {
			console.error(`FAIL ${error.message}`);
			process.exitCode = 1;
		} else {
			throw error;
		}
	}
}
