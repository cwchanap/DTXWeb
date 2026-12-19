// packages/e2e-web/setup/prepare-stack.ts
// Migrate + seed the local Miniflare backend (dtx-api), BEFORE the dev server
// starts. Run by the Playwright webServer command.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
	TEST_USER_ID,
	CHART_A_ID,
	CHART_B_ID,
	CHART_C_ID,
	CHART_D_ID,
	isAuthConfigured
} from '../test-config';
import { createBetterAuthSeedSql } from './seed-better-auth-user';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..', '..', '..');

const pkg = 'dtx-api';
const pkgDir = join(repoRoot, 'packages', pkg);
const persist = '.wrangler/state';
const absPersist = join(pkgDir, persist);
// Discover every SQL migration in lexicographic order so CI applies the same
// set that `wrangler d1 migrations apply` would deploy. Hardcoding the list
// silently skips new migrations (0003 index, 0004 data migration, etc.) and
// lets schema/transform failures slip past e2e.
const migrationsDir = join(repoRoot, 'packages/dtx-api/d1-migrations');
const migrations = readdirSync(migrationsDir)
	.filter((name) => name.endsWith('.sql'))
	.sort()
	.map((name) => join(migrationsDir, name));
const seedFile = join(here, 'seed.sql');
const fixture = join(repoRoot, 'packages/e2e-web/fixtures/test-sample.dtx');
const inventorySeedHelper = join(here, 'seed-inventory.mjs');

// Pre-check: all required files must exist before we start, otherwise failures
// surface as opaque Playwright "webServer timed out after 180s" errors.
for (const [label, path] of [
	...migrations.map((m, i) => [`D1 migration ${i + 1}`, m] as const),
	['seed SQL', seedFile],
	['R2 fixture (test-sample.dtx)', fixture],
	['inventory seed helper', inventorySeedHelper]
] as const) {
	if (!existsSync(path)) {
		throw new Error(`[prepare-stack] missing ${label} at ${path}`);
	}
}

// The D1 database NAME is "dtx-web" in dtx-api's wrangler.jsonc. The local Miniflare
// sqlite resolved by `wrangler d1 execute <name> --local` is the same one the worker
// binds as DB in that package.
const D1_NAME = 'dtx-web';

const wrangler = (label: string, args: string[]): void => {
	try {
		console.log(`[prepare-stack] ${label}...`);
		execFileSync('bunx', ['wrangler', ...args], { cwd: pkgDir, stdio: 'inherit' });
	} catch (err) {
		throw new Error(`[prepare-stack] ${label} failed: ${err}`);
	}
};

// When auth env vars are not configured, use a deterministic dummy UUID so
// non-auth e2e specs can still run (the webServer command always executes
// prepare-stack before Vite starts, regardless of project filters).
const DUMMY_USER_ID = '00000000-0000-0000-0000-000000000000';
const ownerId = isAuthConfigured ? TEST_USER_ID : DUMMY_USER_ID;

// Validate ownerId is a real UUID — a placeholder would create garbage rows.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (!UUID_RE.test(ownerId)) {
	throw new Error(
		`[prepare-stack] ownerId ("${ownerId}") is not a valid UUID. ` +
			'Check the fixed Better Auth test UUID in test-config.ts.'
	);
}

// 1. Fresh state, then apply all migrations in order (CREATE INDEX in some
//    migrations lacks IF NOT EXISTS, so we wipe + re-migrate for a deterministic
//    seed).
rmSync(absPersist, { recursive: true, force: true });
migrations.forEach((migration, i) => {
	wrangler(`apply D1 migration ${i + 1}/${migrations.length}`, [
		'd1',
		'execute',
		D1_NAME,
		'--local',
		'--persist-to',
		persist,
		'--file',
		migration
	]);
});

// Direct SQL execution does not update Wrangler's migration ledger. Record the
// same names so a later `wrangler d1 migrations apply` sees this fresh database
// as fully migrated instead of replaying schema changes.
const migrationHistorySql = [
	'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);',
	...migrations.map(
		(migration) =>
			`INSERT INTO d1_migrations (name, applied_at) VALUES ('${basename(migration)}', CURRENT_TIMESTAMP);`
	)
].join('\n');
const tmpMigrationHistoryDir = mkdtempSync(join(tmpdir(), 'e2e-migration-history-'));
const tmpMigrationHistory = join(tmpMigrationHistoryDir, 'migrations.sql');
try {
	writeFileSync(tmpMigrationHistory, `${migrationHistorySql}\n`);
	wrangler('record D1 migration history', [
		'd1',
		'execute',
		D1_NAME,
		'--local',
		'--persist-to',
		persist,
		'--file',
		tmpMigrationHistory
	]);
} finally {
	rmSync(tmpMigrationHistoryDir, { recursive: true, force: true });
}

// 2. Seed the Better Auth user into this same freshly migrated D1. The
//    generated replacement password is written only to a short-lived local
//    SQL file and is never sent to a remote service.
if (isAuthConfigured) {
	const authSeedSql = await createBetterAuthSeedSql();
	const tmpAuthSeedDir = mkdtempSync(join(tmpdir(), 'e2e-auth-seed-'));
	const tmpAuthSeed = join(tmpAuthSeedDir, 'seed.sql');
	try {
		writeFileSync(tmpAuthSeed, `${authSeedSql}\n`);
		wrangler('seed Better Auth user', [
			'd1',
			'execute',
			D1_NAME,
			'--local',
			'--persist-to',
			persist,
			'--file',
			tmpAuthSeed
		]);
	} finally {
		rmSync(tmpAuthSeedDir, { recursive: true, force: true });
	}
}

// 3. Seed application rows (idempotent: the seed deletes ids 1001/1002/1003/1004/1005 first).
const seedSql = readFileSync(seedFile, 'utf8').replaceAll('__TEST_USER_ID__', ownerId);
const tmpSeedDir = mkdtempSync(join(tmpdir(), 'e2e-seed-'));
const tmpSeed = join(tmpSeedDir, 'seed.sql');
try {
	writeFileSync(tmpSeed, seedSql);
	wrangler('seed D1 rows', [
		'd1',
		'execute',
		D1_NAME,
		'--local',
		'--persist-to',
		persist,
		'--file',
		tmpSeed
	]);
} finally {
	// Always clean up the temp file containing the UUID to avoid leaking on failure.
	rmSync(tmpSeedDir, { recursive: true, force: true });
}

// 4. Put the R2 objects so owner-only charts A/C and public blog chart B report
// has_uploaded_files=true and their chart files are served.
for (const chartId of [CHART_A_ID, CHART_B_ID, CHART_C_ID]) {
	wrangler('put R2 object', [
		'r2',
		'object',
		'put',
		`simfile-dtx/${chartId}/song.dtx`,
		'--local',
		'--persist-to',
		persist,
		'--file',
		fixture
	]);
}

// Chart D: distinct exact keys for duplicate labels, including a nested chart
// key and one declared key (1004/missing.dtx in seed.sql) that is never
// uploaded. The catalog spec asserts those persisted keys and the null
// fileUrl for the missing-inventory row.
const chartDFiles: Array<{ name: string; dlevel: number }> = [
	{ name: 'basic.dtx', dlevel: 40 },
	{ name: 'extra.dtx', dlevel: 50 },
	{ name: 'maniac.dtx', dlevel: 60 },
	{ name: 'sub/lead.dtx', dlevel: 85 }
];
const baseChartText = readFileSync(fixture, 'utf8');
const tmpChartDDir = mkdtempSync(join(tmpdir(), 'e2e-chart-d-'));
try {
	for (const { name, dlevel } of chartDFiles) {
		const chartPath = join(tmpChartDDir, name.replaceAll('/', '_'));
		const chartText = baseChartText.replace(/^#DLEVEL:.*$/m, `#DLEVEL: ${dlevel}`);
		writeFileSync(chartPath, chartText);
		wrangler(`put R2 object (${name})`, [
			'r2',
			'object',
			'put',
			`simfile-dtx/${CHART_D_ID}/${name}`,
			'--local',
			'--persist-to',
			persist,
			'--file',
			chartPath
		]);
	}
} finally {
	rmSync(tmpChartDDir, { recursive: true, force: true });
}

// 5. Record every actual R2 object's size/uploaded in simfile_objects through
//    the local binding. The exact declared chart keys and the inventory are
//    what the reader serves; nothing is matched at read time.
try {
	console.log('[prepare-stack] seed R2 inventory from local object metadata...');
	execFileSync(
		'node',
		[
			inventorySeedHelper,
			pkgDir,
			join(absPersist, 'v3'),
			String(CHART_A_ID),
			String(CHART_B_ID),
			String(CHART_C_ID),
			String(CHART_D_ID)
		],
		{ cwd: pkgDir, stdio: 'inherit' }
	);
} catch (err) {
	throw new Error(`[prepare-stack] seed R2 inventory failed: ${err}`);
}

// Chart B also needs a SET.def so the editor (vite dev) can load chart 1002
// client-side from R2. Keep this upload AFTER inventory seeding: seed-inventory
// lists every object under 1002/ and would otherwise record set.def in
// simfile_objects, changing chart 1002's inventory/catalog. Chart E (1005)
// deliberately gets no R2 objects.
const tmpChartBDir = mkdtempSync(join(tmpdir(), 'e2e-chart-b-'));
try {
	const setDefPath = join(tmpChartBDir, 'set.def');
	writeFileSync(setDefPath, '#TITLE E2E Download Chart\n#L1LABEL BASIC\n#L1FILE song.dtx\n');
	wrangler('put R2 object (set.def)', [
		'r2',
		'object',
		'put',
		`simfile-dtx/${CHART_B_ID}/set.def`,
		'--local',
		'--persist-to',
		persist,
		'--file',
		setDefPath
	]);
} finally {
	rmSync(tmpChartBDir, { recursive: true, force: true });
}

console.log(
	`[prepare-stack] seeded ${pkg} local Miniflare (charts 1001/1002/1003/1004/1005; 1005 Drive-only with no R2/inventory + R2 ${CHART_A_ID}/${CHART_B_ID}/${CHART_C_ID}/song.dtx + ${CHART_B_ID}/set.def + ${CHART_D_ID} exact chart keys + inventory)`
);
