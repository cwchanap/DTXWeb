// Verifies the app-only drizzle-kit snapshot (drizzle-app/) is in sync with
// src/db/schema.ts and that the published 0009 SQL is exactly the generated
// additive migration. The baseline 0000 SQL is generation metadata only and is
// never applied; Wrangler remains the sole applier of d1-migrations.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(fileURLToPath(new URL('..', import.meta.url)), '..');
const outDir = join(packageDir, 'drizzle-app');
const publishedPath = join(packageDir, 'd1-migrations', '0009_simfile_inventory.sql');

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

	// 2. Every generated migration must be mapped. Only the 0000 baseline and
	// the single published 0001 -> 0009 pair are allowed; an unpublished
	// non-baseline migration means the numbered Wrangler SQL was skipped.
	// shortcut: HPA-1045 publishes exactly one additive migration; extend this
	// mapping when a later schema change generates another numbered pair.
	const generatedSqlFiles = readdirSync(outDir)
		.filter((name) => /^\d{4}_.+\.sql$/.test(name))
		.sort();
	const baselineFiles = generatedSqlFiles.filter((name) => /^0000_/.test(name));
	const additiveFiles = generatedSqlFiles.filter((name) => /^0001_/.test(name));
	const unmappedFiles = generatedSqlFiles.filter(
		(name) => !/^0000_/.test(name) && !/^0001_/.test(name)
	);
	if (unmappedFiles.length > 0) {
		fail(`unpublished generated migration(s): ${unmappedFiles.join(', ')}`);
	}
	if (baselineFiles.length !== 1) {
		fail(
			`expected exactly one generated baseline migration, found ${baselineFiles.join(', ')}`
		);
	}
	if (additiveFiles.length !== 1) {
		fail(
			`expected exactly one generated additive migration, found ${additiveFiles.join(', ')}`
		);
	}
	const generatedStatements = toStatements(readFileSync(join(outDir, additiveFiles[0]), 'utf8'));
	const publishedStatements = toStatements(readFileSync(publishedPath, 'utf8'));
	if (JSON.stringify(generatedStatements) !== JSON.stringify(publishedStatements)) {
		fail('published 0009_simfile_inventory.sql does not match the generated additive SQL');
	}

	// 3. The published migration must stay strictly additive: exactly one new
	// table, one index, and the two exact bare nullable columns. Comparing the
	// full ALTER strings rejects NOT NULL/DEFAULT or any other clause that the
	// generated SQL could also contain.
	if (publishedStatements.length !== 4) {
		fail(`expected 4 additive statements, found ${publishedStatements.length}`);
	}
	const createTables = publishedStatements.filter((statement) =>
		statement.startsWith('CREATE TABLE')
	);
	const createIndexes = publishedStatements.filter((statement) =>
		statement.startsWith('CREATE INDEX')
	);
	const alters = publishedStatements.filter((statement) => statement.startsWith('ALTER TABLE'));
	if (
		createTables.length !== 1 ||
		!createTables[0].startsWith('CREATE TABLE `simfile_objects` (')
	) {
		fail(`expected one CREATE TABLE for simfile_objects, found ${createTables.join(' | ')}`);
	}
	const expectedIndex =
		'CREATE INDEX `idx_simfile_objects_simfile_id` ON `simfile_objects` (`simfile_id`)';
	if (createIndexes.length !== 1 || createIndexes[0] !== expectedIndex) {
		fail(
			`expected exact index statement "${expectedIndex}", found ${createIndexes.join(' | ')}`
		);
	}
	const expectedAlters = [
		'ALTER TABLE `dtx_files` ADD `r2_key` text',
		'ALTER TABLE `simfiles` ADD `r2_preview_key` text'
	];
	if (JSON.stringify(alters) !== JSON.stringify(expectedAlters)) {
		fail(`expected exactly ${expectedAlters.join(' and ')}, found ${alters.join(' | ')}`);
	}
};

try {
	run();
	console.log('PASS app snapshot matches src/db/schema.ts (no generated migration)');
	console.log('PASS published 0009_simfile_inventory.sql matches generated SQL and is additive');
} catch (error) {
	if (error instanceof CheckFailure) {
		console.error(`FAIL ${error.message}`);
		process.exitCode = 1;
	} else {
		throw error;
	}
}
