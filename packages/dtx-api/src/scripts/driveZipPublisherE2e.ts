/**
 * Local end-to-end check for the Drive ZIP publisher (HPA-1046). It runs the real publication
 * Workflow, the real packaging container (built from container/drive-zip-publisher in Docker)
 * and a local D1 under `wrangler dev`. Google Drive is an in-process protocol fixture. The
 * publish Workflow's Drive and token calls and the container's Drive calls go to that fixture.
 * Schema-side Drive calls (backup setup and token refresh outside the Workflow) are not routed
 * through it, and no scenario here exercises them.
 *
 *   bun run e2e:drive-zip
 *
 * Needs Docker running. The fixture listens on DRIVE_ZIP_E2E_FIXTURE_HOST (default 172.17.0.1,
 * the Docker bridge gateway that the host and the container both reach). The container image
 * is built from a scratch copy of the Dockerfile in a temporary directory. Set
 * DRIVE_ZIP_E2E_CA_BUNDLE to a CA bundle when TLS is re-signed by a proxy. The copy then trusts
 * it for bun install. The repository Dockerfile is never changed.
 *
 * Environment (optional): DRIVE_ZIP_E2E_API_PORT (8787), DRIVE_ZIP_E2E_FIXTURE_PORT (18081),
 * DRIVE_ZIP_E2E_FIXTURE_HOST, DRIVE_ZIP_E2E_CA_BUNDLE, DRIVE_ZIP_E2E_REMOVE_RUN_DIR=1.
 *
 * The run directory (derived config, D1 state, wrangler log, evidence.json) is kept under the
 * system temp directory and printed at the end. Exit status is 1 unless every scenario passes;
 * a scenario whose timing window was missed is reported as NOT RUN and also exits 1.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Database } from 'bun:sqlite';
import JSZip from 'jszip';
import { hashPassword } from 'better-auth/crypto';
import { setTokenUtil } from 'better-auth/oauth2';
import { deriveE2eWranglerConfig } from '../../container/drive-zip-publisher/deriveE2eWranglerConfig';
import {
	createDriveProtocolFixture,
	md5Hex,
	type DriveProtocolFixture
} from '../testing/driveProtocolFixture';

const execFileAsync = promisify(execFile);

const API_ROOT = resolve(import.meta.dirname, '../..');
const REPO_CONTAINER_DIR = join(API_ROOT, 'container/drive-zip-publisher');
const WRANGLER_BIN = join(API_ROOT, '../../node_modules/.bin/wrangler');
const MIGRATIONS_DIR = join(API_ROOT, 'd1-migrations');

const API_PORT = Number(process.env.DRIVE_ZIP_E2E_API_PORT ?? 8787);
const FIXTURE_PORT = Number(process.env.DRIVE_ZIP_E2E_FIXTURE_PORT ?? 18081);
const FIXTURE_HOST = process.env.DRIVE_ZIP_E2E_FIXTURE_HOST ?? '172.17.0.1';
const CA_BUNDLE = process.env.DRIVE_ZIP_E2E_CA_BUNDLE;
const API = `http://127.0.0.1:${API_PORT}`;
const DRIVE_ORIGIN = `http://${FIXTURE_HOST}:${FIXTURE_PORT}`;
/** The web origin the local config trusts. Cookie-authenticated POSTs must send it as Origin. */
const WEB_ORIGIN = 'http://localhost:5173';

/** Local-only values. The secret encrypts the seeded Drive grant for this run's wrangler dev. */
const AUTH_SECRET = 'drive-zip-e2e-secret-0123456789abcdef0123456789';
const ACCESS_TOKEN = 'drive-zip-e2e-access-token';
const OWNER_ID = 'drive-zip-e2e-owner';
const OWNER_EMAIL = 'drive-zip-e2e@example.test';
const OWNER_PASSWORD = 'drive-zip-e2e-password';
const OTHER_ID = 'drive-zip-e2e-other';
const OTHER_EMAIL = 'drive-zip-e2e-other@example.test';
const OTHER_PASSWORD = 'drive-zip-e2e-other-password';
const GOOGLE_ACCOUNT_ROW = 'drive-zip-e2e-google-row';
const BACKUP_ROOT = 'e2e-backup-root';
const PUBLISH_FOLDER = 'e2e-publish-folder';
const SCOPES =
	'openid https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file';
const HOUR_MS = 3_600_000;

const TOKEN_CONTEXT = {
	options: { account: { encryptOAuthTokens: true } },
	secretConfig: AUTH_SECRET
} as unknown as Parameters<typeof setTokenUtil>[1];

/** The value as the Worker stores it: encrypted with the run's auth secret. */
const encryptedToken = async (value: string): Promise<string> => {
	const encrypted = await setTokenUtil(value, TOKEN_CONTEXT);
	if (!encrypted) throw new Error('token encryption returned no value');
	return encrypted;
};

const encoder = new TextEncoder();
const bytesOf = (value: string): Uint8Array => encoder.encode(value);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

type Check = { name: string; ok: boolean; observed: string };
type Outcome = {
	id: string;
	title: string;
	status: 'PASS' | 'FAIL' | 'NOT RUN';
	checks: Check[];
	durationMs: number;
	error?: string;
};

/** A timing window was missed, so the scenario proves nothing. It is reported as not run. */
class Inconclusive extends Error {}

const check = (name: string, ok: boolean, observed: unknown): Check => ({
	name,
	ok,
	observed: typeof observed === 'string' ? observed : JSON.stringify(observed)
});

class GraphqlError extends Error {
	constructor(
		readonly code: string,
		message: string
	) {
		super(message);
	}
}

type Publication = {
	status: string | null;
	errorCode: string | null;
	errorPaths: string[];
	publishedAt: string | null;
	isRepublish: boolean;
	archiveFileId: string | null;
};

type SimfileView = {
	id: string;
	title: string | null;
	isPublished: boolean;
	downloadUrl: string | null;
	googleDriveFileId: string | null;
};

const PUBLICATION_FIELDS = 'status errorCode errorPaths publishedAt isRepublish archiveFileId';

// ---------------------------------------------------------------------------
// Drive fixture: one song per scenario, with nested charts, files that must be
// excluded, and a shared publish folder that is public.
// ---------------------------------------------------------------------------

const chartText = (level: number, version: string, references: string[]): Uint8Array =>
	bytesOf(
		[
			'#TITLE: Nested Song',
			'#ARTIST: Drive E2E',
			'#BPM: 150',
			`#DLEVEL: ${level}`,
			...references.map(
				(file, index) => `#WAV${String(index + 1).padStart(2, '0')}: ${file}`
			),
			`; fixture version ${version}`,
			''
		].join('\n')
	);

const soundBytes = (name: string): Uint8Array => bytesOf(`RIFF-fixture-${name}-v1`);

type SongFixture = {
	prefix: string;
	folder: string;
	nestedFolder: string;
	basic: string;
	extra: string;
	kick: string;
	snare: string;
};

/** A nested multi-chart song. Its folder holds files the archive must omit. */
const seedNestedSong = (fixture: DriveProtocolFixture, prefix: string): SongFixture => {
	const ids = {
		prefix,
		folder: `${prefix}-folder`,
		nestedFolder: `${prefix}-nested`,
		basic: `${prefix}-basic`,
		extra: `${prefix}-extra`,
		kick: `${prefix}-kick`,
		snare: `${prefix}-snare`
	};
	fixture.addFolder({ id: ids.folder, name: prefix, parents: [BACKUP_ROOT] });
	fixture.addFolder({ id: ids.nestedFolder, name: 'nested', parents: [ids.folder] });
	fixture.addFile({
		id: ids.basic,
		name: 'basic.dtx',
		parents: [ids.folder],
		bytes: chartText(40, `${prefix}-basic-v1`, ['nested/kick.wav'])
	});
	fixture.addFile({
		id: ids.extra,
		name: 'extra.dtx',
		parents: [ids.folder],
		bytes: chartText(50, `${prefix}-extra-v1`, ['nested/snare.wav', 'nested/kick.wav'])
	});
	fixture.addFile({
		id: ids.kick,
		name: 'kick.wav',
		parents: [ids.nestedFolder],
		bytes: soundBytes(`${prefix}-kick`)
	});
	fixture.addFile({
		id: ids.snare,
		name: 'snare.wav',
		parents: [ids.nestedFolder],
		bytes: soundBytes(`${prefix}-snare`)
	});
	// Must be left out: a hidden file, a system file, a DAW project, an old ZIP, a shortcut.
	fixture.addFile({
		id: `${prefix}-hidden`,
		name: '.hidden-take.wav',
		parents: [ids.folder],
		bytes: soundBytes('hidden')
	});
	fixture.addFile({
		id: `${prefix}-thumbs`,
		name: 'Thumbs.db',
		parents: [ids.folder],
		bytes: bytesOf('thumbs')
	});
	fixture.addFile({
		id: `${prefix}-daw`,
		name: 'project.cpr',
		parents: [ids.folder],
		bytes: bytesOf('daw')
	});
	fixture.addFile({
		id: `${prefix}-old-zip`,
		name: 'old-version.zip',
		parents: [ids.folder],
		mimeType: 'application/zip',
		bytes: bytesOf('old zip')
	});
	fixture.addFile({
		id: `${prefix}-shortcut`,
		name: 'Charts shortcut',
		parents: [ids.folder],
		mimeType: 'application/vnd.google-apps.shortcut',
		bytes: bytesOf('')
	});
	return ids;
};

/** The archive entries a correct publication of a nested song holds, with their Drive bytes. */
const expectedArchive = (
	fixture: DriveProtocolFixture,
	song: SongFixture
): Map<string, Uint8Array> =>
	new Map([
		['basic.dtx', fixture.entries.get(song.basic)!.bytes!],
		['extra.dtx', fixture.entries.get(song.extra)!.bytes!],
		['nested/kick.wav', fixture.entries.get(song.kick)!.bytes!],
		['nested/snare.wav', fixture.entries.get(song.snare)!.bytes!]
	]);

const zipEntries = async (bytes: Uint8Array): Promise<Map<string, Uint8Array>> => {
	const zip = await JSZip.loadAsync(bytes);
	const entries = new Map<string, Uint8Array>();
	for (const file of Object.values(zip.files)) {
		if (!file.dir) entries.set(file.name, await file.async('uint8array'));
	}
	return entries;
};

const sameEntries = (
	actual: Map<string, Uint8Array>,
	expected: Map<string, Uint8Array>
): { ok: boolean; observed: string } => {
	const names = [...actual.keys()].sort();
	const sameNames = JSON.stringify(names) === JSON.stringify([...expected.keys()].sort());
	const sameBytes = [...expected].every(
		([name, bytes]) => actual.has(name) && md5Hex(actual.get(name)!) === md5Hex(bytes)
	);
	return { ok: sameNames && sameBytes, observed: JSON.stringify(names) };
};

// ---------------------------------------------------------------------------
// Process and port helpers. Every process started here is tracked and stopped by pid.
// ---------------------------------------------------------------------------

type DockerContainer = { id: string; image: string };

const dockerContainers = async (): Promise<DockerContainer[]> => {
	const { stdout } = await execFileAsync('docker', [
		'ps',
		'-a',
		'--no-trunc',
		'--format',
		'{{.ID}}\t{{.Image}}'
	]);
	return stdout
		.split('\n')
		.filter(Boolean)
		.map((line) => {
			const [id, image = ''] = line.split('\t');
			return { id, image };
		});
};

/**
 * The images wrangler builds for the publisher container (cloudflare-dev/<class name>:<hash>) and
 * the egress proxy it starts beside a container (cloudflare/proxy-everything). Cleanup removes
 * only containers of these images that this run created.
 */
const PUBLISHER_OR_PROXY_IMAGE =
	/^cloudflare-dev\/drivezippublishercontainer:|^cloudflare\/proxy-everything([:@]|$)/;

/** Stops the child's process group: wrangler and the workerd it starts. SIGKILL after 20 seconds. */
const stopProcessGroup = async (child: ChildProcess): Promise<void> => {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	const pid = child.pid;
	const exited = new Promise<void>((done) => child.once('exit', () => done()));
	try {
		process.kill(-pid, 'SIGTERM');
	} catch {
		return;
	}
	let killer: ReturnType<typeof setTimeout> | undefined;
	const forced = new Promise<void>((done) => {
		killer = setTimeout(() => {
			try {
				process.kill(-pid, 'SIGKILL');
			} catch {
				// Already gone.
			}
			done();
		}, 20_000);
	});
	await Promise.race([exited, forced]);
	clearTimeout(killer);
	await exited;
};

const waitForHealthz = async (child: ChildProcess, logPath: string): Promise<void> => {
	const deadline = Date.now() + 240_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(`wrangler dev exited early; see ${logPath}`);
		}
		try {
			const response = await fetch(`${API}/healthz`);
			if (response.ok) return;
		} catch {
			// Not listening yet.
		}
		await sleep(1000);
	}
	throw new Error(`wrangler dev did not answer /healthz; see ${logPath}`);
};

// ---------------------------------------------------------------------------
// Run directory: derived config, scratch image, D1 state and the seed SQL.
// ---------------------------------------------------------------------------

const prepareImageDirectory = (runDir: string): string => {
	const target = join(runDir, 'image', 'drive-zip-publisher');
	mkdirSync(target, { recursive: true });
	cpSync(REPO_CONTAINER_DIR, target, {
		recursive: true,
		filter: (source) => {
			const name = source.slice(REPO_CONTAINER_DIR.length + 1);
			return !(
				name === 'node_modules' ||
				name.startsWith('node_modules/') ||
				name.endsWith('.test.ts') ||
				name === 'fakeDrive.ts' ||
				name === 'smokeCheck.ts' ||
				name === 'smoke.sh' ||
				name === 'tsconfig.json' ||
				name === 'deriveE2eWranglerConfig.ts'
			);
		}
	});
	const dockerfile = readFileSync(join(REPO_CONTAINER_DIR, 'Dockerfile'), 'utf8');
	let scratch = dockerfile;
	if (CA_BUNDLE) {
		cpSync(CA_BUNDLE, join(target, 'drive-zip-e2e-ca.crt'));
		scratch = dockerfile
			.replace(
				'WORKDIR /app\n',
				'WORKDIR /app\nCOPY drive-zip-e2e-ca.crt /tmp/drive-zip-e2e-ca.crt\n'
			)
			.replace(
				'RUN bun install',
				'RUN NODE_EXTRA_CA_CERTS=/tmp/drive-zip-e2e-ca.crt bun install'
			);
	}
	writeFileSync(join(target, 'Dockerfile'), scratch);
	return join(target, 'Dockerfile');
};

const deriveConfig = (runDir: string, dockerfile: string): string => {
	// Bun reads JSONC through require(), so comments and trailing commas in wrangler.jsonc parse.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const source = require(join(API_ROOT, 'wrangler.jsonc')) as Record<string, unknown>;
	const derived = deriveE2eWranglerConfig(source, {
		apiRoot: API_ROOT,
		driveOrigin: DRIVE_ORIGIN
	});
	// Only the publisher container is built. The BGM transcoder is off in this check, and its
	// image needs apk packages that a sandbox without Alpine DNS cannot fetch.
	const containers = (derived.containers as { class_name: string; image: string }[]).filter(
		(container) => container.class_name === 'DriveZipPublisherContainer'
	);
	for (const container of containers) container.image = dockerfile;
	derived.containers = containers;
	const path = join(runDir, 'wrangler.jsonc');
	writeFileSync(path, `${JSON.stringify(derived, null, '\t')}\n`);
	writeFileSync(
		join(runDir, '.dev.vars'),
		`BETTER_AUTH_SECRET=${AUTH_SECRET}\nGOOGLE_AUTH_CLIENT_ID=drive-zip-e2e-client-id\nGOOGLE_AUTH_CLIENT_SECRET=drive-zip-e2e-client-secret\n`
	);
	return path;
};

const sqlString = (value: string | null): string =>
	value === null ? 'NULL' : `'${value.replaceAll("'", "''")}'`;

const buildSeedSql = async (
	tokenAccess: string,
	tokenRefresh: string,
	passwordHash: string,
	otherPasswordHash: string,
	songs: Array<{ id: number; title: string; isPublished: 0 | 1; folder: string; prefix: string }>
): Promise<string> => {
	const now = Date.now();
	const lines = [
		`INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (${sqlString(OWNER_ID)}, 'Drive E2E Owner', ${sqlString(OWNER_EMAIL)}, 1, ${now}, ${now});`,
		`INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES ('drive-zip-e2e-credential', ${sqlString(OWNER_ID)}, 'credential', ${sqlString(OWNER_ID)}, ${sqlString(passwordHash)}, ${now}, ${now});`,
		`INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (${sqlString(OTHER_ID)}, 'Drive E2E Other', ${sqlString(OTHER_EMAIL)}, 1, ${now}, ${now});`,
		`INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES ('drive-zip-e2e-other-credential', ${sqlString(OTHER_ID)}, 'credential', ${sqlString(OTHER_ID)}, ${sqlString(otherPasswordHash)}, ${now}, ${now});`,
		`INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token, id_token, access_token_expires_at, refresh_token_expires_at, scope, updated_at) VALUES (${sqlString(GOOGLE_ACCOUNT_ROW)}, 'google-sub-drive-zip-e2e', 'google', ${sqlString(OWNER_ID)}, ${sqlString(tokenAccess)}, ${sqlString(tokenRefresh)}, 'id-token-e2e', ${now + 6 * HOUR_MS}, ${now + 7 * 86_400_000}, ${sqlString(SCOPES)}, ${now});`,
		`INSERT INTO drive_backup_settings (user_id, google_account_row_id, backup_root_folder_id, publish_folder_id) VALUES (${sqlString(OWNER_ID)}, ${sqlString(GOOGLE_ACCOUNT_ROW)}, ${sqlString(BACKUP_ROOT)}, ${sqlString(PUBLISH_FOLDER)});`
	];
	for (const song of songs) {
		lines.push(
			`INSERT INTO simfiles (id, title, artist, bpm, user_id, is_published, download_url, google_drive_file_id, google_drive_source_folder_id, updated_at) VALUES (${song.id}, ${sqlString(song.title)}, 'Drive E2E', 150, ${sqlString(OWNER_ID)}, ${song.isPublished}, NULL, NULL, ${sqlString(song.folder)}, '2026-06-01T00:00:00.000Z');`
		);
		lines.push(
			`INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('BASIC', 40, ${song.id}, ${sqlString(`${song.prefix}/basic.dtx`)});`,
			`INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('EXTRA', 50, ${song.id}, ${sqlString(`${song.prefix}/extra.dtx`)});`
		);
	}
	return lines.join('\n');
};

const wranglerD1 = async (configPath: string, statePath: string, file: string): Promise<void> => {
	await execFileAsync(
		WRANGLER_BIN,
		[
			'd1',
			'execute',
			'dtx-web',
			'--local',
			'--config',
			configPath,
			'--persist-to',
			statePath,
			'--file',
			file
		],
		{
			cwd: API_ROOT,
			env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
			maxBuffer: 64 * 1024 * 1024
		}
	);
};

const migrateAndSeed = async (
	runDir: string,
	configPath: string,
	statePath: string,
	seedSql: string
): Promise<void> => {
	const migrations = readdirSync(MIGRATIONS_DIR)
		.filter((name) => /^\d{4}_.+\.sql$/.test(name))
		.sort()
		.map((name) => readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
	const sqlFile = join(runDir, 'seed.sql');
	writeFileSync(sqlFile, `${migrations.join('\n')}\n${seedSql}\n`);
	await wranglerD1(configPath, statePath, sqlFile);
};

/** Read-only view of the local D1 file that wrangler dev writes under the state directory. */
const openD1 = (statePath: string): Database => {
	const d1Dir = join(statePath, 'v3', 'd1');
	const files: string[] = [];
	const walk = (dir: string): void => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.name.endsWith('.sqlite')) files.push(path);
		}
	};
	walk(d1Dir);
	const largest = files.sort((a, b) => statSync(b).size - statSync(a).size)[0];
	if (!largest) throw new Error(`no D1 database under ${d1Dir}`);
	return new Database(largest, { readonly: true });
};

// ---------------------------------------------------------------------------
// Owner session and GraphQL.
// ---------------------------------------------------------------------------

/** Signs in with the email and password and returns the session cookie header. */
const signInAs = async (email: string, password: string): Promise<string> => {
	const response = await fetch(`${API}/api/auth/sign-in/email`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin: WEB_ORIGIN },
		body: JSON.stringify({ email, password })
	});
	if (!response.ok) throw new Error(`sign-in failed with HTTP ${response.status}`);
	const sessionCookie = response.headers
		.getSetCookie()
		.map((value) => value.split(';')[0])
		.join('; ');
	if (!sessionCookie.includes('session_token'))
		throw new Error('sign-in returned no session cookie');
	return sessionCookie;
};

let ownerCookie = '';

const gql = async <T>(
	query: string,
	variables: Record<string, unknown> = {},
	sessionCookie = ownerCookie
): Promise<T> => {
	const response = await fetch(`${API}/graphql`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', cookie: sessionCookie, origin: WEB_ORIGIN },
		body: JSON.stringify({ query, variables })
	});
	const body = (await response.json()) as {
		data?: T;
		errors?: { message: string; extensions?: { code?: string } }[];
	};
	if (body.errors?.length) {
		const [first] = body.errors;
		throw new GraphqlError(first.extensions?.code ?? 'ERROR', first.message);
	}
	return body.data as T;
};

const publish = (
	simfileId: string,
	expectedDownloadUrl: string | null,
	sessionCookie?: string
): Promise<Publication> =>
	gql<{ publishSimfile: Publication }>(
		`mutation Publish($id: ID!, $expectedDownloadUrl: String) {
			publishSimfile(id: $id, expectedDownloadUrl: $expectedDownloadUrl) { ${PUBLICATION_FIELDS} }
		}`,
		{ id: simfileId, expectedDownloadUrl },
		sessionCookie
	).then((data) => data.publishSimfile);

const publication = (simfileId: string, sessionCookie?: string): Promise<Publication> =>
	gql<{ simfilePublication: Publication }>(
		`query Pub($id: ID!) { simfilePublication(id: $id) { ${PUBLICATION_FIELDS} } }`,
		{ id: simfileId },
		sessionCookie
	).then((data) => data.simfilePublication);

/** The GraphQL error code a call is refused with, or `accepted`. */
const refusalOf = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
		return 'accepted';
	} catch (error) {
		return error instanceof GraphqlError ? error.code : 'error';
	}
};

const simfile = (simfileId: string): Promise<SimfileView> =>
	gql<{ simfile: SimfileView }>(
		`query Song($id: ID!) { simfile(id: $id) { id title isPublished downloadUrl googleDriveFileId } }`,
		{ id: simfileId }
	).then((data) => data.simfile);

const updateSong = (simfileId: string, input: Record<string, unknown>): Promise<unknown> =>
	gql(
		`mutation Update($id: ID!, $input: UpdateSimfileInput!) { updateSimfile(id: $id, input: $input) { id } }`,
		{ id: simfileId, input }
	);

const TERMINAL = new Set(['PUBLISHED', 'FAILED']);

const settled = async (simfileId: string): Promise<Publication> => {
	const deadline = Date.now() + 300_000;
	for (;;) {
		const current = await publication(simfileId);
		if (current.status && TERMINAL.has(current.status)) return current;
		if (Date.now() > deadline) throw new Error(`job for song ${simfileId} did not settle`);
		await sleep(1000);
	}
};

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

type World = {
	fixture: DriveProtocolFixture;
	db: Database;
	songs: Record<string, { id: string; fixture: SongFixture }>;
};

const runScenario = async (
	id: string,
	title: string,
	body: (checks: Check[]) => Promise<void>
): Promise<Outcome> => {
	const checks: Check[] = [];
	const started = Date.now();
	const durationMs = () => Date.now() - started;
	try {
		await body(checks);
		return {
			id,
			title,
			status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
			checks,
			durationMs: durationMs()
		};
	} catch (error) {
		if (error instanceof Inconclusive) {
			return {
				id,
				title,
				status: 'NOT RUN',
				checks,
				durationMs: durationMs(),
				error: error.message
			};
		}
		return {
			id,
			title,
			status: 'FAIL',
			checks,
			durationMs: durationMs(),
			error: error instanceof Error ? `${error.name}: ${error.message}` : String(error)
		};
	}
};

const archiveDetails = (world: World, archiveId: string | null) => {
	const entry = archiveId ? world.fixture.entries.get(archiveId) : undefined;
	return entry
		? { md5: md5Hex(entry.bytes!), version: entry.version, parents: entry.parents }
		: null;
};

const destinationZips = (world: World): string[] =>
	[...world.fixture.entries.values()]
		.filter(
			(entry) =>
				entry.mimeType === 'application/zip' && entry.parents.includes(PUBLISH_FOLDER)
		)
		.map((entry) => entry.id);

const chartRows = (world: World, id: string): string[] =>
	(
		world.db
			.prepare(
				'SELECT id, label, level, r2_key FROM dtx_files WHERE simfile_id = ? ORDER BY id'
			)
			.all(Number(id)) as Record<string, string | number | null>[]
	).map((row) => JSON.stringify(row));

const songRow = (world: World, id: string) =>
	world.db
		.prepare('SELECT updated_at, is_published FROM simfiles WHERE id = ?')
		.get(Number(id)) as Record<string, string | number | null> | undefined;

const jobRow = (world: World, id: string) =>
	world.db
		.prepare(
			'SELECT job_id, status, archive_file_id, archive_md5, published_at, error_code, error_paths, updated_at FROM drive_publications WHERE simfile_id = ?'
		)
		.get(Number(id)) as Record<string, string | null> | undefined;

const scenarios = async (world: World): Promise<Outcome[]> => {
	const { fixture, songs } = world;
	const outcomes: Outcome[] = [];

	// 1. Nested multi-chart publication.
	outcomes.push(
		await runScenario(
			'1',
			'Nested multi-chart publish: bytes, paths, exclusions, link, visibility',
			async (checks) => {
				const song = songs.nested;
				const before = await simfile(song.id);
				checks.push(
					check(
						'song starts unpublished with no Drive link',
						!before.isPublished && before.googleDriveFileId === null,
						{
							isPublished: before.isPublished,
							googleDriveFileId: before.googleDriveFileId
						}
					)
				);
				const started = await publish(song.id, before.downloadUrl);
				checks.push(check('publish starts a job', started.status !== null, started.status));
				const done = await settled(song.id);
				checks.push(
					check('job reaches PUBLISHED', done.status === 'PUBLISHED', {
						status: done.status,
						errorCode: done.errorCode,
						errorPaths: done.errorPaths
					})
				);
				const after = await simfile(song.id);
				const archiveId = after.googleDriveFileId;
				checks.push(
					check(
						'song holds the archive link and is visible',
						archiveId !== null &&
							after.downloadUrl === `https://drive.google.com/uc?id=${archiveId}` &&
							after.isPublished,
						{
							googleDriveFileId: archiveId,
							downloadUrl: after.downloadUrl,
							isPublished: after.isPublished
						}
					)
				);
				const zipBytes = archiveId ? fixture.entries.get(archiveId)?.bytes : undefined;
				checks.push(
					check(
						'archive is a ZIP in the publish folder',
						fixture.entries.get(archiveId ?? '')?.mimeType === 'application/zip' &&
							fixture.entries
								.get(archiveId ?? '')
								?.parents.includes(PUBLISH_FOLDER) === true,
						archiveDetails(world, archiveId)
					)
				);
				const expected = expectedArchive(fixture, song.fixture);
				if (zipBytes) {
					const actual = await zipEntries(zipBytes);
					const same = sameEntries(actual, expected);
					checks.push(
						check(
							'ZIP holds exactly the Drive paths and bytes (no hidden, DAW, old ZIP, shortcut)',
							same.ok,
							same.observed
						)
					);
				} else {
					checks.push(
						check(
							'ZIP holds exactly the Drive paths and bytes',
							false,
							'no archive bytes'
						)
					);
				}
				const row = jobRow(world, song.id);
				checks.push(
					check(
						'job row records the archive MD5',
						row?.archive_md5 === (zipBytes ? md5Hex(zipBytes) : 'missing'),
						{ row_status: row?.status, archive_md5: row?.archive_md5 }
					)
				);
			}
		)
	);

	// 6. Metadata and visibility saves on the published song (runs now, while it is published).
	outcomes.push(
		await runScenario(
			'6',
			'Saving metadata and visibility on a published song starts no job and uploads nothing',
			async (checks) => {
				const song = songs.nested;
				const jobBefore = jobRow(world, song.id);
				const requestsBefore = fixture.requests.length;
				const destinationBefore = destinationZips(world).length;
				const sessionsBefore = fixture.sessionStarts();
				await updateSong(song.id, { title: 'Nested Song renamed' });
				await updateSong(song.id, { isPublished: false });
				await updateSong(song.id, { isPublished: true });
				const jobAfter = jobRow(world, song.id);
				const view = await simfile(song.id);
				checks.push(
					check(
						'title saved on the song',
						view.title === 'Nested Song renamed',
						view.title
					)
				);
				checks.push(
					check(
						'no new job row or update',
						jobAfter?.job_id === jobBefore?.job_id &&
							jobAfter?.updated_at === jobBefore?.updated_at,
						{ jobId: jobAfter?.job_id, updated_at: jobAfter?.updated_at }
					)
				);
				checks.push(
					check(
						'no Drive request reached the fixture',
						fixture.requests.length === requestsBefore,
						{ requestsBefore, requestsAfter: fixture.requests.length }
					)
				);
				checks.push(
					check(
						'no archive written',
						destinationZips(world).length === destinationBefore &&
							fixture.sessionStarts() === sessionsBefore,
						{ archives: destinationZips(world).length }
					)
				);
				checks.push(
					check(
						'publication still PUBLISHED',
						(await publication(song.id)).status === 'PUBLISHED',
						(await publication(song.id)).status
					)
				);
			}
		)
	);

	// 2. Republish after a Drive edit.
	outcomes.push(
		await runScenario(
			'2',
			'Republish after a Drive edit keeps the file ID and link, with new content',
			async (checks) => {
				const song = songs.republish;
				await publish(song.id, (await simfile(song.id)).downloadUrl);
				const first = await settled(song.id);
				const firstView = await simfile(song.id);
				const archiveId = firstView.googleDriveFileId!;
				const firstMd5 = md5Hex(fixture.entries.get(archiveId)!.bytes!);
				checks.push(
					check('first publication PUBLISHED', first.status === 'PUBLISHED', {
						status: first.status,
						errorCode: first.errorCode,
						errorPaths: first.errorPaths
					})
				);
				const zipsBefore = destinationZips(world).length;
				fixture.setBytes(
					song.fixture.basic,
					chartText(40, 'republish-basic-v2', ['nested/kick.wav'])
				);
				const republish = await publish(song.id, firstView.downloadUrl);
				checks.push(
					check(
						'second publish is a republish',
						republish.isRepublish === true,
						republish.isRepublish
					)
				);
				const second = await settled(song.id);
				const afterView = await simfile(song.id);
				checks.push(
					check('second job PUBLISHED', second.status === 'PUBLISHED', {
						status: second.status,
						errorCode: second.errorCode,
						errorPaths: second.errorPaths
					})
				);
				checks.push(
					check(
						'file ID and link unchanged',
						afterView.googleDriveFileId === archiveId &&
							afterView.downloadUrl === firstView.downloadUrl,
						{
							archiveId: afterView.googleDriveFileId,
							downloadUrl: afterView.downloadUrl
						}
					)
				);
				checks.push(
					check(
						'no second archive created',
						destinationZips(world).length === zipsBefore,
						destinationZips(world).length
					)
				);
				const newBytes = fixture.entries.get(archiveId)!.bytes!;
				checks.push(
					check('archive content changed', md5Hex(newBytes) !== firstMd5, {
						firstMd5,
						newMd5: md5Hex(newBytes)
					})
				);
				const entries = await zipEntries(newBytes);
				const expected = expectedArchive(fixture, song.fixture);
				const same = sameEntries(entries, expected);
				checks.push(
					check(
						'ZIP holds the edited chart bytes from Drive',
						same.ok &&
							md5Hex(entries.get('basic.dtx')!) ===
								md5Hex(fixture.entries.get(song.fixture.basic)!.bytes!),
						same.observed
					)
				);
			}
		)
	);

	// 3. A missing referenced file fails the job and keeps the previous archive.
	outcomes.push(
		await runScenario(
			'3',
			'Missing referenced file fails with its path; previous archive, link and visibility unchanged',
			async (checks) => {
				const song = songs.missing;
				await publish(song.id, (await simfile(song.id)).downloadUrl);
				const first = await settled(song.id);
				checks.push(
					check('first publication PUBLISHED', first.status === 'PUBLISHED', {
						status: first.status,
						errorCode: first.errorCode
					})
				);
				const before = await simfile(song.id);
				const archiveId = before.googleDriveFileId!;
				const archiveMd5 = md5Hex(fixture.entries.get(archiveId)!.bytes!);
				fixture.entries.delete(song.fixture.kick);
				await publish(song.id, before.downloadUrl);
				const failed = await settled(song.id);
				checks.push(
					check(
						'job FAILED with INVALID_REFERENCE',
						failed.status === 'FAILED' && failed.errorCode === 'INVALID_REFERENCE',
						{ status: failed.status, errorCode: failed.errorCode }
					)
				);
				checks.push(
					check(
						'failure names the missing path',
						failed.errorPaths.includes('nested/kick.wav'),
						failed.errorPaths
					)
				);
				const after = await simfile(song.id);
				checks.push(
					check(
						'link, file ID and visibility unchanged',
						after.googleDriveFileId === archiveId &&
							after.downloadUrl === before.downloadUrl &&
							after.isPublished === before.isPublished,
						{ archiveId: after.googleDriveFileId, isPublished: after.isPublished }
					)
				);
				checks.push(
					check(
						'previous archive bytes unchanged',
						md5Hex(fixture.entries.get(archiveId)!.bytes!) === archiveMd5,
						{ archiveMd5 }
					)
				);
			}
		)
	);

	// 4. A second publish while a job is active is refused.
	outcomes.push(
		await runScenario(
			'4',
			'Second publish while a job is active is refused with zero extra archives',
			async (checks) => {
				const song = songs.busy;
				const zipsBefore = destinationZips(world).length;
				// Both publishes send the link read before the first one. A first job that finishes
				// first changes the stored link, so the second publish is refused (TARGET_CHANGED).
				const expectedDownloadUrl = (await simfile(song.id)).downloadUrl;
				await publish(song.id, expectedDownloadUrl);
				const midway = await publication(song.id);
				if (!midway.status || TERMINAL.has(midway.status)) {
					throw new Inconclusive(
						`the first job had already settled (${midway.status}) before the second publish`
					);
				}
				let refusal: { code: string | null; message: string } | null = null;
				try {
					await publish(song.id, expectedDownloadUrl);
				} catch (error) {
					refusal =
						error instanceof GraphqlError
							? { code: error.code, message: error.message }
							: null;
				}
				if (refusal?.code !== 'CONFLICT') {
					const current = await publication(song.id);
					if (current.status && TERMINAL.has(current.status)) {
						throw new Inconclusive(
							`the first job settled (${current.status}) before the second publish`
						);
					}
				}
				checks.push(
					check(
						'second publish refused with CONFLICT',
						refusal?.code === 'CONFLICT',
						refusal ?? 'accepted'
					)
				);
				const deleteOutcome = await refusalOf(() =>
					gql('mutation Del($id: ID!) { deleteSimfile(id: $id) { __typename } }', {
						id: song.id
					})
				);
				const stillThere = await simfile(song.id);
				checks.push(
					check(
						'delete refused with CONFLICT while the job is active',
						deleteOutcome === 'CONFLICT' && stillThere !== null,
						{ deleteOutcome, songExists: stillThere !== null }
					)
				);
				const done = await settled(song.id);
				checks.push(
					check('first job still PUBLISHED', done.status === 'PUBLISHED', {
						status: done.status,
						errorCode: done.errorCode
					})
				);
				checks.push(
					check(
						'exactly one archive created for the song',
						destinationZips(world).length === zipsBefore + 1,
						destinationZips(world).length - zipsBefore
					)
				);
			}
		)
	);

	// 5. Hiding a song during its first publication keeps it hidden.
	outcomes.push(
		await runScenario(
			'5',
			'Song hidden during its first publication stays hidden after success',
			async (checks) => {
				const song = songs.hidden;
				const before = await simfile(song.id);
				checks.push(
					check(
						'song starts visible',
						before.isPublished === true && before.googleDriveFileId === null,
						before
					)
				);
				await publish(song.id, before.downloadUrl);
				const midway = await publication(song.id);
				await updateSong(song.id, { isPublished: false });
				if (!midway.status || TERMINAL.has(midway.status)) {
					throw new Inconclusive(
						`the job had settled (${midway.status}) before the hide was sent`
					);
				}
				const done = await settled(song.id);
				const after = await simfile(song.id);
				// The bind writes the song's updated_at and the job's published_at from one timestamp.
				// Equal values mean the hide landed before the bind; otherwise the hide came after the
				// publication, and the scenario did not exercise the race.
				const published = jobRow(world, song.id)?.published_at ?? null;
				const songUpdatedAt = songRow(world, song.id)?.updated_at ?? null;
				if (done.status === 'PUBLISHED' && songUpdatedAt !== published) {
					throw new Inconclusive(
						`the hide committed after the bind (song updated_at ${songUpdatedAt}, published_at ${published})`
					);
				}
				checks.push(
					check('job PUBLISHED', done.status === 'PUBLISHED', {
						status: done.status,
						errorCode: done.errorCode
					})
				);
				checks.push(
					check(
						'song still hidden after success',
						after.isPublished === false && after.googleDriveFileId !== null,
						{
							isPublished: after.isPublished,
							googleDriveFileId: after.googleDriveFileId,
							updatedAt: songUpdatedAt,
							publishedAt: published
						}
					)
				);
			}
		)
	);

	// 7. A chart that no longer matches its catalog row fails, and the catalog rows are untouched.
	outcomes.push(
		await runScenario(
			'7',
			'Changed chart level against the catalog fails with CATALOG_MISMATCH; chart rows unchanged',
			async (checks) => {
				const song = songs.catalog;
				const chartRowsBefore = chartRows(world, song.id);
				const zipsBefore = destinationZips(world).length;
				fixture.setBytes(
					song.fixture.basic,
					chartText(41, 'catalog-basic-v2', ['nested/kick.wav'])
				);
				await publish(song.id, (await simfile(song.id)).downloadUrl);
				const done = await settled(song.id);
				checks.push(
					check(
						'job FAILED with CATALOG_MISMATCH',
						done.status === 'FAILED' && done.errorCode === 'CATALOG_MISMATCH',
						{ status: done.status, errorCode: done.errorCode }
					)
				);
				checks.push(
					check(
						'failure names the chart',
						done.errorPaths.includes('basic.dtx'),
						done.errorPaths
					)
				);
				const view = await simfile(song.id);
				checks.push(
					check(
						'no link, no archive, still hidden',
						view.googleDriveFileId === null &&
							view.isPublished === false &&
							destinationZips(world).length === zipsBefore,
						{
							googleDriveFileId: view.googleDriveFileId,
							isPublished: view.isPublished,
							archives: destinationZips(world).length - zipsBefore
						}
					)
				);
				const chartRowsAfter = chartRows(world, song.id);
				checks.push(
					check(
						'chart IDs, labels and levels unchanged',
						JSON.stringify(chartRowsAfter) === JSON.stringify(chartRowsBefore),
						{ before: chartRowsBefore.length, after: chartRowsAfter.length }
					)
				);
			}
		)
	);

	// 8. Another owner cannot start a publication or read the song's publication.
	outcomes.push(
		await runScenario(
			'8',
			'Another user cannot start or read a publication',
			async (checks) => {
				const song = songs.nested;
				const otherCookie = await signInAs(OTHER_EMAIL, OTHER_PASSWORD);
				const jobBefore = jobRow(world, song.id);
				const requestsBefore = fixture.requests.length;
				const startOutcome = await refusalOf(() => publish(song.id, null, otherCookie));
				const readOutcome = await refusalOf(() => publication(song.id, otherCookie));
				const jobAfter = jobRow(world, song.id);
				checks.push(
					check(
						'other user cannot start a publication',
						startOutcome === 'FORBIDDEN',
						startOutcome
					)
				);
				checks.push(
					check(
						'other user cannot read the publication',
						readOutcome === 'FORBIDDEN',
						readOutcome
					)
				);
				checks.push(
					check(
						'no job row change and no Drive request',
						jobAfter?.job_id === jobBefore?.job_id &&
							jobAfter?.updated_at === jobBefore?.updated_at &&
							fixture.requests.length === requestsBefore,
						{ jobId: jobAfter?.job_id }
					)
				);
			}
		)
	);

	// 9. A permission failure while reading a source file leaves the previous archive in place.
	outcomes.push(
		await runScenario(
			'9',
			'Permission failure reading a source file keeps the previous archive, link and visibility',
			async (checks) => {
				const song = songs.republish;
				const before = await simfile(song.id);
				const archiveId = before.googleDriveFileId;
				if (archiveId === null) throw new Inconclusive('the song has no archive to keep');
				const archiveMd5 = md5Hex(fixture.entries.get(archiveId)!.bytes!);
				const tokenCallsBefore = fixture.requestCount('POST', /^\/token$/);
				// An unchanged source reuses the archive without reading its files, so the chart changes
				// first and packaging reads kick.wav.
				fixture.setBytes(
					song.fixture.basic,
					chartText(40, 'republish-basic-v3', ['nested/kick.wav'])
				);
				fixture.inject({
					method: 'GET',
					path: new RegExp(`^/drive/v3/files/${song.fixture.kick}$`),
					fault: { status: 403, reason: 'insufficientFilePermissions' },
					times: 1
				});
				await publish(song.id, before.downloadUrl);
				const failed = await settled(song.id);
				checks.push(
					check(
						'job FAILED with PERMISSION_REQUIRED',
						failed.status === 'FAILED' && failed.errorCode === 'PERMISSION_REQUIRED',
						{
							status: failed.status,
							errorCode: failed.errorCode,
							errorPaths: failed.errorPaths
						}
					)
				);
				const after = await simfile(song.id);
				checks.push(
					check(
						'link, file ID and visibility unchanged',
						after.googleDriveFileId === archiveId &&
							after.downloadUrl === before.downloadUrl &&
							after.isPublished === before.isPublished,
						{ archiveId: after.googleDriveFileId, isPublished: after.isPublished }
					)
				);
				checks.push(
					check(
						'previous archive bytes unchanged',
						md5Hex(fixture.entries.get(archiveId)!.bytes!) === archiveMd5,
						{ archiveMd5 }
					)
				);
				checks.push(
					check(
						'token refresh not attempted',
						fixture.requestCount('POST', /^\/token$/) === tokenCallsBefore,
						fixture.requestCount('POST', /^\/token$/) - tokenCallsBefore
					)
				);
			}
		)
	);

	return outcomes;
};

// ---------------------------------------------------------------------------
// Fixture HTTP front. The Worker and the container reach it on DRIVE_ORIGIN. The resumable
// session URI is built from the origin the request arrived on, so it must stay local.
// ---------------------------------------------------------------------------

const serveFixture = (fixture: DriveProtocolFixture): Promise<Server> =>
	new Promise((ready, failed) => {
		const server = createServer(async (incoming, outgoing) => {
			const chunks: Buffer[] = [];
			for await (const chunk of incoming) chunks.push(chunk as Buffer);
			const local = new URL(incoming.url ?? '/', DRIVE_ORIGIN);
			// The token endpoint is the fixture's oauth2 host, so a refresh is counted as a token call.
			const target =
				local.pathname === '/token'
					? new URL('https://oauth2.googleapis.com/token')
					: new URL(`${local.pathname}${local.search}`, DRIVE_ORIGIN);
			const headers = new Headers();
			for (const [name, value] of Object.entries(incoming.headers)) {
				if (
					!['host', 'connection', 'content-length'].includes(name) &&
					value !== undefined
				) {
					headers.set(name, Array.isArray(value) ? value.join(', ') : value);
				}
			}
			const hasBody = !['GET', 'HEAD'].includes(incoming.method ?? 'GET');
			const response = await fixture.handle(
				new Request(target, {
					method: incoming.method,
					headers,
					body: hasBody && chunks.length > 0 ? Buffer.concat(chunks) : undefined
				})
			);
			const body = Buffer.from(await response.arrayBuffer());
			const responseHeaders: Record<string, string> = {};
			response.headers.forEach((value, name) => {
				if (name !== 'content-length') responseHeaders[name] = value;
			});
			outgoing.writeHead(response.status, responseHeaders);
			outgoing.end(body);
		});
		server.once('error', failed);
		server.listen(FIXTURE_PORT, FIXTURE_HOST, () => ready(server));
	});

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const main = async (): Promise<number> => {
	const runDir = mkdtempSync(join(tmpdir(), 'drive-zip-e2e-'));
	const statePath = join(runDir, 'state');
	const logPath = join(runDir, 'wrangler.log');
	const dockerBefore = new Set((await dockerContainers()).map((container) => container.id));
	let fixtureServer: Server | undefined;
	let wrangler: ChildProcess | undefined;
	let outcomes: Outcome[] = [];
	let readDb: Database | undefined;

	try {
		const fixture = createDriveProtocolFixture({ accessToken: ACCESS_TOKEN });
		fixture.addFolder({ id: BACKUP_ROOT, name: 'Songs' });
		fixture.addFolder({ id: PUBLISH_FOLDER, name: 'Public', publicReader: true });
		const nested = seedNestedSong(fixture, 'song-nested');
		const republish = seedNestedSong(fixture, 'song-republish');
		const missing = seedNestedSong(fixture, 'song-missing');
		const busy = seedNestedSong(fixture, 'song-busy');
		const hidden = seedNestedSong(fixture, 'song-hidden');
		const catalog = seedNestedSong(fixture, 'song-catalog');
		fixtureServer = await serveFixture(fixture);

		const dockerfile = prepareImageDirectory(runDir);
		const configPath = deriveConfig(runDir, dockerfile);
		const tokenAccess = await encryptedToken(ACCESS_TOKEN);
		const tokenRefresh = await encryptedToken('drive-zip-e2e-refresh-token');
		const passwordHash = await hashPassword(OWNER_PASSWORD);
		const otherPasswordHash = await hashPassword(OTHER_PASSWORD);
		const songs = [
			{
				id: 9001,
				title: 'Nested Song',
				isPublished: 0 as const,
				folder: nested.folder,
				prefix: nested.prefix
			},
			{
				id: 9002,
				title: 'Republish Song',
				isPublished: 0 as const,
				folder: republish.folder,
				prefix: republish.prefix
			},
			{
				id: 9003,
				title: 'Missing Song',
				isPublished: 0 as const,
				folder: missing.folder,
				prefix: missing.prefix
			},
			{
				id: 9004,
				title: 'Busy Song',
				isPublished: 0 as const,
				folder: busy.folder,
				prefix: busy.prefix
			},
			{
				id: 9005,
				title: 'Hidden Song',
				isPublished: 1 as const,
				folder: hidden.folder,
				prefix: hidden.prefix
			},
			{
				id: 9006,
				title: 'Catalog Song',
				isPublished: 0 as const,
				folder: catalog.folder,
				prefix: catalog.prefix
			}
		];
		await migrateAndSeed(
			runDir,
			configPath,
			statePath,
			await buildSeedSql(tokenAccess, tokenRefresh, passwordHash, otherPasswordHash, songs)
		);

		const logFd = openSync(logPath, 'w');
		wrangler = spawn(
			WRANGLER_BIN,
			[
				'dev',
				'--config',
				configPath,
				'--ip',
				'127.0.0.1',
				'--port',
				String(API_PORT),
				'--persist-to',
				statePath,
				'--show-interactive-dev-session=false'
			],
			{
				cwd: API_ROOT,
				detached: true,
				stdio: ['ignore', logFd, logFd],
				env: {
					...process.env,
					WRANGLER_SEND_METRICS: 'false',
					WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: '1',
					CI: '1'
				}
			}
		);
		closeSync(logFd);
		await waitForHealthz(wrangler, logPath);
		ownerCookie = await signInAs(OWNER_EMAIL, OWNER_PASSWORD);

		readDb = openD1(statePath);
		const world: World = {
			fixture,
			db: readDb,
			songs: {
				nested: { id: '9001', fixture: nested },
				republish: { id: '9002', fixture: republish },
				missing: { id: '9003', fixture: missing },
				busy: { id: '9004', fixture: busy },
				hidden: { id: '9005', fixture: hidden },
				catalog: { id: '9006', fixture: catalog }
			}
		};
		outcomes = await scenarios(world);
		const tokenCalls = fixture.requestCount('POST', /^\/token$/);
		const evidence = {
			runDir,
			driveOrigin: DRIVE_ORIGIN,
			fixtureRequests: fixture.requests.length,
			tokenRefreshRequests: tokenCalls,
			outcomes
		};
		writeFileSync(join(runDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
		for (const outcome of outcomes) {
			console.log(
				`[${outcome.status}] ${outcome.id}. ${outcome.title} (${(outcome.durationMs / 1000).toFixed(1)}s)`
			);
			for (const item of outcome.checks) {
				console.log(`    ${item.ok ? 'ok  ' : 'FAIL'} ${item.name}: ${item.observed}`);
			}
			if (outcome.error) console.log(`    error: ${outcome.error}`);
		}
		console.log(`token refresh requests to the fixture: ${tokenCalls}`);
		console.log(`run directory: ${runDir}`);
		return outcomes.every((outcome) => outcome.status === 'PASS') ? 0 : 1;
	} catch (error) {
		console.error('drive-zip e2e aborted:', error instanceof Error ? error.message : error);
		console.error(`run directory: ${runDir}`);
		return 1;
	} finally {
		readDb?.close();
		if (wrangler) await stopProcessGroup(wrangler);
		fixtureServer?.close();
		const created = (await dockerContainers()).filter(
			(container) =>
				!dockerBefore.has(container.id) && PUBLISHER_OR_PROXY_IMAGE.test(container.image)
		);
		if (created.length > 0) {
			const ids = created.map((container) => container.id);
			await execFileAsync('docker', ['rm', '-f', ...ids]).catch((error: unknown) => {
				// wrangler's own teardown can be removing one of these at the same time, so the
				// error is reported, not fatal. Check with docker ps -a if it persists.
				console.error(
					`docker rm -f reported an error for ${ids.length} container(s); a removal may already be running:`,
					error instanceof Error ? error.message : error
				);
			});
		}
		console.log(
			`cleanup targeted ${created.length} publisher or proxy container(s) created by this run`
		);
		if (process.env.DRIVE_ZIP_E2E_REMOVE_RUN_DIR === '1') {
			rmSync(runDir, { recursive: true, force: true });
		}
	}
};

process.exitCode = await main();
