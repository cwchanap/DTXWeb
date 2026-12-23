// @vitest-environment node
//
// HPA-1046 Task 4b: publication job on real local D1 (Miniflare, every migration
// applied). Google Drive is the in-memory protocol fixture and the packaging
// container is the in-process fake, so no network or real credentials are used.
// Each test asserts the Drive writes it expects, not only the database state.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTokenUtil } from 'better-auth/oauth2';
import type { D1Database } from '@cloudflare/workers-types';
import type { Env } from '../env';
import {
	DRIVE_PUBLICATION_ATTEMPT_MS,
	DrivePublicationFailure,
	driveDownloadUrl,
	prepareAndUpload,
	reconcileDrivePublicationJob,
	recordDrivePublicationFailure,
	startDriveZipPublication,
	verifyAndBind,
	type DrivePublicationDeps,
	type DrivePublicationJobRef
} from './drivePublication';
import {
	createDriveProtocolFixture,
	md5Hex,
	type DriveProtocolFixture
} from '../testing/driveProtocolFixture';
import {
	createFakeDriveZipContainer,
	type FakeDriveZipContainer
} from '../testing/fakeDriveZipContainer';
import { bindDrivePublication, getDrivePublication } from '../db/queries';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// Race hook: runs once, just before the next target check, as a refresh by another
// operation landing between the job's read and its check would.
const targetHook = vi.hoisted(() => ({
	beforeNextCheck: null as null | (() => Promise<void>)
}));
vi.mock('../db/queries', async () => {
	const actual = await vi.importActual<typeof import('../db/queries')>('../db/queries');
	return {
		...actual,
		isDrivePublicationTargetCurrent: async (
			...args: Parameters<typeof actual.isDrivePublicationTargetCurrent>
		) => {
			const hook = targetHook.beforeNextCheck;
			if (hook) {
				targetHook.beforeNextCheck = null;
				await hook();
			}
			return actual.isDrivePublicationTargetCurrent(...args);
		}
	};
});

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
	.filter((fileName) => /^\d{4}_.+\.sql$/.test(fileName))
	.sort()
	.map((fileName) => ({
		fileName,
		statements: readFileSync(join(MIGRATIONS_DIR, fileName), 'utf8')
			.split('\n')
			.filter((line) => !line.trim().startsWith('--'))
			.join('\n')
			.split(';')
			.map((s) => s.trim())
			.filter(Boolean)
	}));

const SECRET = 'job-test-secret-0123456789abcdef0123456789';
const OWNER = 'owner-user-1';
const ACCOUNT = 'google-account-row-1';
const ACCOUNT_TWO = 'google-account-row-2';
const ROOT = 'backup-root-1';
const SOURCE = 'source-folder-1';
const DEST = 'publish-folder-1';
const DEST_TWO = 'publish-folder-2';
const ROOT_TWO = 'backup-root-2';
const CHART = 'chart-file-1';
const CHART_NAME = 'song.dtx';
const CHART_LABEL = 'SONG';
const CHART_LEVEL = 50;
const CHART_KEY = 'simfile-key/song.dtx';
const LINKED = 'linked-archive-1';
const HOUR_MS = 3_600_000;

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const chartV1 = text('#TITLE: Song\n#DLEVEL: 50\n#BPM: 150\n');
const chartV2 = text('#TITLE: Song\n#DLEVEL: 50\n#BPM: 160\n');

let mf: Miniflare;
let rawDb: D1Database;
/** Wraps D1 so the next batch fails before anything commits, as a D1 outage does. */
let failNextBatch = false;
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
	rawDb = await mf.getD1Database('TEST_DB');
	db = new Proxy(rawDb, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== 'function') return value;
			if (property === 'batch') {
				return (...args: unknown[]) => {
					if (failNextBatch) {
						failNextBatch = false;
						return Promise.reject(new Error('D1 unavailable'));
					}
					return (value as (...a: unknown[]) => unknown).apply(target, args);
				};
			}
			return value.bind(target);
		}
	}) as D1Database;
});

afterAll(async () => {
	await mf.dispose();
});

const resetAndMigrate = async () => {
	await rawDb.batch(
		[
			'account',
			'session',
			'scores',
			'chart_scores',
			'dtx_files',
			'simfile_objects',
			'user_profiles',
			'drive_publications',
			'drive_backup_settings',
			'simfiles',
			'device_code',
			'rate_limit',
			'user',
			'verification'
		].map((table) => rawDb.prepare(`DROP TABLE IF EXISTS \`${table}\``))
	);
	for (const migration of MIGRATIONS) {
		await rawDb.batch(migration.statements.map((stmt) => rawDb.prepare(stmt)));
	}
};

const tokenContext = {
	options: { account: { encryptOAuthTokens: true } },
	secretConfig: SECRET
} as unknown as Parameters<typeof setTokenUtil>[1];

const seedOwner = async (fixture: DriveProtocolFixture): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			'INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
		)
		.bind(OWNER, 'Owner', 'owner@example.com', now, now)
		.run();
	const access = await setTokenUtil(fixture.accessToken, tokenContext);
	const refresh = await setTokenUtil('refresh-token-1', tokenContext);
	for (const accountId of [ACCOUNT, ACCOUNT_TWO]) {
		await db
			.prepare(
				`INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token,
				   id_token, access_token_expires_at, refresh_token_expires_at, scope, updated_at)
				 VALUES (?, ?, 'google', ?, ?, ?, 'id-token-1', ?, ?, ?, ?)`
			)
			.bind(
				accountId,
				`google-sub-${accountId}`,
				OWNER,
				access,
				refresh,
				now + HOUR_MS,
				now + 7 * 86_400_000,
				'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
				now
			)
			.run();
	}
	await db
		.prepare(
			'INSERT INTO drive_backup_settings (user_id, google_account_row_id, backup_root_folder_id, publish_folder_id) VALUES (?, ?, ?, ?)'
		)
		.bind(OWNER, ACCOUNT, ROOT, DEST)
		.run();
};

/** A Drive tree with one song folder, one chart, and a public destination folder. */
const seedDrive = (fixture: DriveProtocolFixture): void => {
	fixture.addFolder({ id: ROOT, name: 'Songs' });
	fixture.addFolder({ id: SOURCE, name: 'Song', parents: [ROOT] });
	fixture.addFolder({ id: DEST, name: 'Public', publicReader: true });
	fixture.addFolder({ id: DEST_TWO, name: 'Other', publicReader: true });
	fixture.addFile({ id: CHART, name: CHART_NAME, parents: [SOURCE], bytes: chartV1 });
};

const seedSong = async (
	overrides: {
		googleDriveFileId?: string | null;
		downloadUrl?: string | null;
		isPublished?: 0 | 1;
		sourceFolderId?: string | null;
		withChart?: boolean;
	} = {}
): Promise<number> => {
	const row = await db
		.prepare(
			`INSERT INTO simfiles (title, artist, bpm, user_id, is_published, download_url,
			   google_drive_file_id, google_drive_source_folder_id, updated_at)
			 VALUES ('Song', 'Artist', 150, ?, ?, ?, ?, ?, '2026-06-01T00:00:00.000Z') RETURNING id`
		)
		.bind(
			OWNER,
			overrides.isPublished ?? 0,
			overrides.downloadUrl ?? null,
			overrides.googleDriveFileId ?? null,
			overrides.sourceFolderId === undefined ? SOURCE : overrides.sourceFolderId
		)
		.first<{ id: number }>();
	if (overrides.withChart !== false) {
		await db
			.prepare('INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES (?, ?, ?, ?)')
			.bind(CHART_LABEL, CHART_LEVEL, row!.id, CHART_KEY)
			.run();
	}
	return row!.id;
};

const simfileRow = (simfileId: number) =>
	db
		.prepare(
			'SELECT is_published, download_url, google_drive_file_id, google_drive_source_folder_id FROM simfiles WHERE id = ?'
		)
		.bind(simfileId)
		.first<{
			is_published: number;
			download_url: string | null;
			google_drive_file_id: string | null;
			google_drive_source_folder_id: string | null;
		}>();

const setSimfileRow = (simfileId: number, column: string, value: unknown) =>
	db.prepare(`UPDATE simfiles SET ${column} = ? WHERE id = ?`).bind(value, simfileId).run();

/** One test's world: the Drive fixture, the fake container and the job's dependencies. */
type World = {
	fixture: DriveProtocolFixture;
	container: FakeDriveZipContainer;
	env: Env;
	deps: DrivePublicationDeps;
	workflow: { create: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
	clock: { now: number };
};

const makeWorld = async (): Promise<World> => {
	const fixture = createDriveProtocolFixture();
	seedDrive(fixture);
	await seedOwner(fixture);
	const container = createFakeDriveZipContainer({ fetchImpl: fixture.fetch });
	const workflow = {
		create: vi.fn(async () => ({ id: 'workflow-instance', status: vi.fn() })),
		get: vi.fn(async () => ({ status: async () => ({ status: 'running' }) }))
	};
	const env = {
		DB: db,
		BETTER_AUTH_SECRET: SECRET,
		GOOGLE_AUTH_CLIENT_ID: 'client-id',
		GOOGLE_AUTH_CLIENT_SECRET: 'client-secret',
		PUBLISH_DRIVE_ZIP_WORKFLOW: workflow
	} as unknown as Env;
	const clock = { now: Date.now() };
	const deps: DrivePublicationDeps = {
		env,
		fetchImpl: fixture.fetch,
		container: container.client,
		now: () => clock.now,
		newAttemptId: () => randomUUID()
	};
	return { fixture, container, env, deps, workflow, clock };
};

const startJob = async (
	world: World,
	simfileId: number,
	input: {
		expectedDownloadUrl?: string | null;
		archive?: 'CREATE_NEW' | 'REPLACE_LINKED' | null;
	} = {}
) => {
	const result = await startDriveZipPublication(
		world.env,
		{
			userId: OWNER,
			simfileId,
			expectedDownloadUrl: input.expectedDownloadUrl ?? null,
			archive: input.archive ?? null
		},
		() => world.clock.now
	);
	if (result.kind !== 'started') throw new Error(`start refused: ${result.kind}`);
	const ref: DrivePublicationJobRef = { simfileId, jobId: result.jobId, userId: OWNER };
	return { result, ref };
};

const runJob = async (world: World, ref: DrivePublicationJobRef): Promise<void> => {
	await prepareAndUpload(world.deps, ref);
	await verifyAndBind(world.deps, ref);
};

/**
 * Starts a first publication whose create response is lost: Drive holds the reserved archive
 * and the job's attempt is saved, so the next attempt plans against that archive.
 */
const losePlannedArchive = async (world: World, simfileId: number) => {
	world.fixture.inject({ method: 'PUT', path: /^\/upload\/session\//, fault: 'lose-response' });
	const { ref } = await startJob(world, simfileId);
	expect((await failureOf(prepareAndUpload(world.deps, ref))).code).toBe('DRIVE_UNAVAILABLE');
	const reserved = (await publicationOf(simfileId))!.archiveFileId!;
	return { ref, reserved };
};

/** The failure code a job step throws, or the test fails. */
const failureOf = async (promise: Promise<unknown>): Promise<DrivePublicationFailure> => {
	try {
		await promise;
	} catch (error) {
		if (error instanceof DrivePublicationFailure) return error;
		throw error;
	}
	throw new Error('expected the job step to fail');
};

const publicationOf = (simfileId: number) => getDrivePublication(db, simfileId);

const archiveFiles = (fixture: DriveProtocolFixture) =>
	[...fixture.entries.values()].filter(
		(entry) => entry.mimeType === 'application/zip' && entry.parents.includes(DEST)
	);

const TOKEN_HOST = 'oauth2.googleapis.com';

/** Requests that change Drive: creates, updates and chunk uploads. Reads and token refreshes are not writes. */
const driveWrites = (fixture: DriveProtocolFixture) =>
	fixture.requests.filter((request) => request.method !== 'GET' && request.host !== TOKEN_HOST);

const tokenRefreshes = (fixture: DriveProtocolFixture) =>
	fixture.requests.filter((request) => request.host === TOKEN_HOST).length;

/** A refresh by another operation: the stored access token and its expiry are rewritten. */
const refreshStoredToken = async (fixture: DriveProtocolFixture): Promise<void> => {
	await db
		.prepare('UPDATE account SET access_token = ?, access_token_expires_at = ? WHERE id = ?')
		.bind(await setTokenUtil(fixture.accessToken, tokenContext), Date.now() + HOUR_MS, ACCOUNT)
		.run();
};

beforeEach(async () => {
	await resetAndMigrate();
	failNextBatch = false;
	targetHook.beforeNextCheck = null;
});

describe('first publication and republish (real D1, Drive fixture)', () => {
	it('publishes a first archive into the public folder and makes the song visible', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);

		await runJob(world, ref);

		const archives = archiveFiles(world.fixture);
		expect(archives).toHaveLength(1);
		expect(world.fixture.sessionStarts()).toBe(1);
		const published = await simfileRow(simfileId);
		expect(published).toMatchObject({
			is_published: 1,
			google_drive_file_id: archives[0].id,
			download_url: driveDownloadUrl(archives[0].id)
		});
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'PUBLISHED',
			archiveFileId: archives[0].id
		});
	});

	it('republish updates the bound archive in place and keeps its file ID', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await runJob(world, (await startJob(world, simfileId)).ref);
		const first = await simfileRow(simfileId);
		const archiveId = first!.google_drive_file_id!;
		const creates = world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/);

		world.fixture.setBytes(CHART, chartV2);
		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: first!.download_url
		});
		await runJob(world, ref);

		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(creates);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: archiveId,
			download_url: driveDownloadUrl(archiveId),
			is_published: 1
		});
		const drivenBytes = world.fixture.entries.get(archiveId)?.bytes;
		expect(drivenBytes).toBeDefined();
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'PUBLISHED',
			archiveMd5: md5Hex(drivenBytes!)
		});
	});

	it('a published song that the owner hid stays hidden when it is republished', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await runJob(world, (await startJob(world, simfileId)).ref);
		const first = await simfileRow(simfileId);
		await setSimfileRow(simfileId, 'is_published', 0);

		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: first!.download_url
		});
		await runJob(world, ref);

		expect(await simfileRow(simfileId)).toMatchObject({ is_published: 0 });
	});

	it('a song with a manual link becomes visible on its first job once the archive is bound', async () => {
		const world = await makeWorld();
		world.fixture.addFile({
			id: LINKED,
			name: 'legacy.zip',
			parents: [DEST],
			bytes: text('legacy archive'),
			mimeType: 'application/zip'
		});
		const link = driveDownloadUrl(LINKED);
		const simfileId = await seedSong({ downloadUrl: link, isPublished: 0 });

		const noChoice = await startDriveZipPublication(
			world.env,
			{ userId: OWNER, simfileId, expectedDownloadUrl: link, archive: null },
			() => world.clock.now
		);
		expect(noChoice.kind).toBe('archive-choice-required');

		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'REPLACE_LINKED'
		});
		await runJob(world, ref);

		expect(await simfileRow(simfileId)).toMatchObject({
			is_published: 1,
			google_drive_file_id: LINKED,
			download_url: link
		});
		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(0);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
	});
});

describe('non-Drive manual links', () => {
	it('a non-Drive link needs no archive choice, and stays in place until the new archive binds', async () => {
		const world = await makeWorld();
		const link = 'https://www.dropbox.com/s/abc123/song.zip?dl=0';
		const simfileId = await seedSong({ downloadUrl: link, isPublished: 0 });

		const replaceLinked = await startDriveZipPublication(
			world.env,
			{ userId: OWNER, simfileId, expectedDownloadUrl: link, archive: 'REPLACE_LINKED' },
			() => world.clock.now
		);
		expect(replaceLinked.kind).toBe('archive-link-invalid');

		const { ref } = await startJob(world, simfileId, { expectedDownloadUrl: link });
		await prepareAndUpload(world.deps, ref);
		expect(await simfileRow(simfileId)).toMatchObject({ download_url: link, is_published: 0 });
		await verifyAndBind(world.deps, ref);

		const archives = archiveFiles(world.fixture);
		expect(archives).toHaveLength(1);
		expect(await simfileRow(simfileId)).toMatchObject({
			is_published: 1,
			google_drive_file_id: archives[0].id,
			download_url: driveDownloadUrl(archives[0].id)
		});
	});
});

describe('manual Drive ZIP links the app is not yet authorized for', () => {
	it('an unauthorized linked ZIP fails with no Drive write, then publishes once it is authorized', async () => {
		const world = await makeWorld();
		world.fixture.addFile({
			id: LINKED,
			name: 'legacy.zip',
			parents: [DEST],
			bytes: text('legacy archive'),
			mimeType: 'application/zip',
			appAuthorized: false
		});
		const link = driveDownloadUrl(LINKED);
		const simfileId = await seedSong({ downloadUrl: link, isPublished: 0 });

		const first = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'REPLACE_LINKED'
		});
		const failure = await failureOf(prepareAndUpload(world.deps, first.ref));

		expect(failure.code).toBe('ARCHIVE_NOT_AUTHORIZED');
		expect(driveWrites(world.fixture)).toEqual([]);
		await recordDrivePublicationFailure(world.env, first.ref, { code: failure.code });
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'FAILED',
			errorCode: 'ARCHIVE_NOT_AUTHORIZED',
			archiveFileId: LINKED
		});

		world.fixture.patch(LINKED, { appAuthorized: true });
		const retry = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'REPLACE_LINKED'
		});
		await runJob(world, retry.ref);

		expect(await simfileRow(simfileId)).toMatchObject({
			is_published: 1,
			google_drive_file_id: LINKED,
			download_url: link
		});
		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(0);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
	});

	it('a linked ZIP typed application/x-zip-compressed by Windows is replaced in place', async () => {
		const world = await makeWorld();
		world.fixture.addFile({
			id: LINKED,
			name: 'windows.zip',
			parents: [DEST],
			bytes: text('legacy archive'),
			mimeType: 'application/x-zip-compressed'
		});
		const link = driveDownloadUrl(LINKED);
		const simfileId = await seedSong({ downloadUrl: link, isPublished: 0 });
		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'REPLACE_LINKED'
		});

		await runJob(world, ref);

		expect(await simfileRow(simfileId)).toMatchObject({
			is_published: 1,
			google_drive_file_id: LINKED,
			download_url: link
		});
		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(0);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
	});
});

describe('starting a job', () => {
	it('lets one of two concurrent starts through and refuses the other', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();

		const results = await Promise.all(
			[1, 2].map(() =>
				startDriveZipPublication(
					world.env,
					{ userId: OWNER, simfileId, expectedDownloadUrl: null, archive: null },
					() => world.clock.now
				)
			)
		);

		expect(results.map((result) => result.kind).sort()).toEqual(['conflict', 'started']);
		expect(world.workflow.create).toHaveBeenCalledTimes(1);
	});

	it('refuses a start when the URL the owner was shown is no longer the stored one', async () => {
		const world = await makeWorld();
		const newer = driveDownloadUrl('moved-elsewhere');
		const simfileId = await seedSong({ downloadUrl: newer });

		const result = await startDriveZipPublication(
			world.env,
			{ userId: OWNER, simfileId, expectedDownloadUrl: null, archive: null },
			() => world.clock.now
		);

		expect(result.kind).toBe('target-changed');
		expect(world.workflow.create).not.toHaveBeenCalled();
		expect(world.fixture.requests).toEqual([]);
		expect(await publicationOf(simfileId)).toBeNull();
		expect(await simfileRow(simfileId)).toMatchObject({ download_url: newer });
	});

	it('fails the row with WORKFLOW_UNAVAILABLE when the Workflow cannot be created', async () => {
		const world = await makeWorld();
		world.workflow.create.mockRejectedValueOnce(new Error('limit reached'));
		const simfileId = await seedSong();

		const result = await startDriveZipPublication(
			world.env,
			{ userId: OWNER, simfileId, expectedDownloadUrl: null, archive: null },
			() => world.clock.now
		);

		expect(result).toEqual({ kind: 'failed', errorCode: 'WORKFLOW_UNAVAILABLE' });
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'FAILED',
			errorCode: 'WORKFLOW_UNAVAILABLE'
		});
	});
});

describe('refusals and changes before a Drive write', () => {
	it('TARGET_CHANGED when the URL changes during packaging, with no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		const otherUrl = driveDownloadUrl('moved-during-packaging');
		world.container.hooks.beforePackage = async () => {
			await setSimfileRow(simfileId, 'download_url', otherUrl);
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(world.fixture.sessionStarts()).toBe(0);
		expect(await simfileRow(simfileId)).toMatchObject({ download_url: otherUrl });
	});

	it('SOURCE_CHANGED when the source changes after packaging, with no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			world.fixture.setBytes(CHART, chartV2);
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('SOURCE_CHANGED');
		expect(world.fixture.sessionStarts()).toBe(0);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('SOURCE_CHANGED when the chart changes during packaging, with no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.beforePackage = async () => {
			world.fixture.setBytes(CHART, chartV2);
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('SOURCE_CHANGED');
		expect(world.fixture.sessionStarts()).toBe(0);
	});

	it('TARGET_CHANGED when the destination changes after upload and before bind', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, ref);
		const writesBeforeBind = world.fixture.sessionStarts();
		await db
			.prepare('UPDATE drive_backup_settings SET publish_folder_id = ? WHERE user_id = ?')
			.bind(DEST_TWO, OWNER)
			.run();

		const failure = await failureOf(verifyAndBind(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(world.fixture.sessionStarts()).toBe(writesBeforeBind);
		expect(await simfileRow(simfileId)).toMatchObject({ google_drive_file_id: null });
	});

	it('TARGET_CHANGED when the account changes after upload and before bind', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, ref);
		await db
			.prepare('UPDATE drive_backup_settings SET google_account_row_id = ? WHERE user_id = ?')
			.bind(ACCOUNT_TWO, OWNER)
			.run();

		const failure = await failureOf(verifyAndBind(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(await simfileRow(simfileId)).toMatchObject({ google_drive_file_id: null });
	});

	it('NO_CHART_FILES when the manifest holds no chart', async () => {
		const world = await makeWorld();
		world.fixture.addFolder({ id: 'no-chart-source', name: 'Empty', parents: [ROOT] });
		world.fixture.addFile({
			id: 'sound-only',
			name: 'kick.wav',
			parents: ['no-chart-source'],
			bytes: text('RIFF')
		});
		const simfileId = await seedSong({ sourceFolderId: 'no-chart-source', withChart: false });
		const { ref } = await startJob(world, simfileId);

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('NO_CHART_FILES');
		expect(world.fixture.sessionStarts()).toBe(0);
	});
});

describe('publish settings changed after packaging', () => {
	it('TARGET_CHANGED when the destination changes after packaging, with zero Drive writes', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			await db
				.prepare('UPDATE drive_backup_settings SET publish_folder_id = ? WHERE user_id = ?')
				.bind(DEST_TWO, OWNER)
				.run();
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('TARGET_CHANGED when the backup root changes after packaging, with zero Drive writes', async () => {
		const world = await makeWorld();
		world.fixture.addFolder({ id: ROOT_TWO, name: 'Songs 2' });
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			// Changing the root clears the publish folder, as the settings upsert does.
			await db
				.prepare(
					'UPDATE drive_backup_settings SET backup_root_folder_id = ?, publish_folder_id = NULL WHERE user_id = ?'
				)
				.bind(ROOT_TWO, OWNER)
				.run();
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('TARGET_CHANGED when the same destination is selected again under a new root, with zero Drive writes', async () => {
		const world = await makeWorld();
		world.fixture.addFolder({ id: ROOT_TWO, name: 'Songs 2' });
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			await db
				.prepare(
					'UPDATE drive_backup_settings SET backup_root_folder_id = ? WHERE user_id = ?'
				)
				.bind(ROOT_TWO, OWNER)
				.run();
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('DESTINATION_INVALID when the publish folder moves under the backup root before a create, with zero Drive writes', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			world.fixture.patch(DEST, { parents: [ROOT] });
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('DESTINATION_INVALID');
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(await publicationOf(simfileId)).toMatchObject({ status: 'PREPARING' });
	});

	it('DESTINATION_INVALID when the publish folder moves under the backup root before an update, with zero Drive writes', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await runJob(world, (await startJob(world, simfileId)).ref);
		const published = await simfileRow(simfileId);
		world.fixture.setBytes(CHART, chartV2);
		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: published!.download_url
		});
		world.container.hooks.afterPackage = async () => {
			world.fixture.patch(DEST, { parents: [ROOT] });
		};
		const writesBefore = driveWrites(world.fixture).length;

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('DESTINATION_INVALID');
		expect(driveWrites(world.fixture)).toHaveLength(writesBefore);
		expect(await publicationOf(simfileId)).toMatchObject({ status: 'PREPARING' });
	});
});

describe('Drive failures', () => {
	it('a permission failure on create stops the job with PERMISSION_REQUIRED and no retry', async () => {
		const world = await makeWorld();
		world.fixture.inject({
			method: 'POST',
			path: /^\/upload\/drive\/v3\/files$/,
			fault: { status: 403, reason: 'insufficientFilePermissions' }
		});
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('PERMISSION_REQUIRED');
		expect(failure.retryable).toBe(false);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('a refresh that drops drive.file stops the job before packaging', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 1000, ACCOUNT)
			.run();
		const fetchDrive = world.deps.fetchImpl!;
		world.deps.fetchImpl = async (input, init) =>
			new URL(input).hostname === TOKEN_HOST
				? Response.json({
						access_token: world.fixture.accessToken,
						expires_in: 3600,
						scope: 'https://www.googleapis.com/auth/drive.readonly'
					})
				: fetchDrive(input, init);
		let packaged = false;
		world.container.hooks.beforePackage = async () => {
			packaged = true;
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('PERMISSION_REQUIRED');
		expect(packaged).toBe(false);
		expect(driveWrites(world.fixture)).toEqual([]);
	});

	it('a revoked grant stops the job with RECONNECT_REQUIRED', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.fixture.revoke();

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('RECONNECT_REQUIRED');
		expect(world.fixture.sessionStarts()).toBe(0);
	});
});

describe('lost responses and retries', () => {
	it('a lost create response leaves one file, and the retry reuses the reserved ID without a second upload', async () => {
		const world = await makeWorld();
		world.fixture.inject({
			method: 'PUT',
			path: /^\/upload\/session\//,
			fault: 'lose-response'
		});
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);

		const failure = await failureOf(prepareAndUpload(world.deps, ref));
		expect(failure.code).toBe('DRIVE_UNAVAILABLE');
		expect(failure.retryable).toBe(true);
		const reserved = (await publicationOf(simfileId))?.archiveFileId;
		expect(reserved).toEqual(expect.any(String));
		expect(archiveFiles(world.fixture).map((file) => file.id)).toEqual([reserved]);

		await prepareAndUpload(world.deps, ref);
		await verifyAndBind(world.deps, ref);

		expect(world.fixture.sessionStarts()).toBe(1);
		expect(archiveFiles(world.fixture).map((file) => file.id)).toEqual([reserved]);
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: reserved,
			is_published: 1
		});
	});

	it('a lost container before upload repackages and creates under the reserved ID', async () => {
		const world = await makeWorld();
		world.container.hooks.beforeUpload = async () => {
			world.container.loseAttempts();
		};
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);

		const failure = await failureOf(prepareAndUpload(world.deps, ref));
		expect(failure.code).toBe('ARCHIVE_NOT_FOUND');
		const reserved = (await publicationOf(simfileId))?.archiveFileId;
		expect(archiveFiles(world.fixture)).toHaveLength(0);

		world.container.hooks.beforeUpload = undefined;
		await prepareAndUpload(world.deps, ref);
		await verifyAndBind(world.deps, ref);

		expect(world.fixture.sessionStarts()).toBe(1);
		expect(archiveFiles(world.fixture).map((file) => file.id)).toEqual([reserved]);
	});

	it('a lost bind response finds the job already PUBLISHED and writes nothing', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await runJob(world, ref);
		const requestsBefore = world.fixture.requests.length;

		await expect(verifyAndBind(world.deps, ref)).resolves.toEqual({ status: 'published' });

		expect(world.fixture.requests.length).toBe(requestsBefore);
	});

	it('a failed bind retries without a second upload', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, ref);
		failNextBatch = true;

		await expect(verifyAndBind(world.deps, ref)).rejects.toThrow('D1 unavailable');
		expect(await simfileRow(simfileId)).toMatchObject({ google_drive_file_id: null });

		await expect(verifyAndBind(world.deps, ref)).resolves.toEqual({ status: 'published' });
		expect(world.fixture.sessionStarts()).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({ is_published: 1 });
	});
});

describe('retrying a first archive and republish guards', () => {
	it('after a create and a failed bind, a retry with changed backup updates the same file with the new bytes', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const first = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, first.ref);
		const archiveId = (await publicationOf(simfileId))!.archiveFileId!;
		const firstBytes = world.fixture.entries.get(archiveId)!.bytes!.slice();
		failNextBatch = true;
		await expect(verifyAndBind(world.deps, first.ref)).rejects.toThrow('D1 unavailable');
		// The Workflow records the final failure once its bind retries run out.
		await recordDrivePublicationFailure(world.env, first.ref, { code: 'INTERNAL_ERROR' });
		world.fixture.setBytes(CHART, chartV2);

		const retry = await startJob(world, simfileId);
		await runJob(world, retry.ref);

		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(1);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
		expect(world.fixture.sessionStarts()).toBe(2);
		expect(archiveFiles(world.fixture).map((file) => file.id)).toEqual([archiveId]);
		const newBytes = world.fixture.entries.get(archiveId)!.bytes!;
		expect(md5Hex(newBytes)).not.toBe(md5Hex(firstBytes));
		expect(new TextDecoder().decode(newBytes)).toContain('#BPM: 160');
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'PUBLISHED',
			archiveMd5: md5Hex(newBytes)
		});
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: archiveId,
			is_published: 1
		});
	});

	it('a first archive whose link the owner pastes is not overwritten by CREATE_NEW', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const first = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, first.ref);
		const archiveId = (await publicationOf(simfileId))!.archiveFileId!;
		failNextBatch = true;
		await expect(verifyAndBind(world.deps, first.ref)).rejects.toThrow('D1 unavailable');
		await recordDrivePublicationFailure(world.env, first.ref, { code: 'INTERNAL_ERROR' });
		// The owner pastes that ZIP's link into the still-unbound song, then edits the ZIP in Drive.
		await setSimfileRow(simfileId, 'download_url', driveDownloadUrl(archiveId));
		world.fixture.setBytes(archiveId, text('edited by the owner'));

		const retry = await startJob(world, simfileId, {
			expectedDownloadUrl: driveDownloadUrl(archiveId),
			archive: 'CREATE_NEW'
		});
		await runJob(world, retry.ref);

		expect(new TextDecoder().decode(world.fixture.entries.get(archiveId)!.bytes!)).toBe(
			'edited by the owner'
		);
		const boundId = (await simfileRow(simfileId))!.google_drive_file_id!;
		expect(boundId).not.toBe(archiveId);
		expect(
			archiveFiles(world.fixture)
				.map((file) => file.id)
				.sort()
		).toEqual([archiveId, boundId].sort());
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: boundId,
			download_url: driveDownloadUrl(boundId),
			is_published: 1
		});
	});

	it('a reserved ID that holds unexpected bytes fails the job with ARCHIVE_CONFLICT and no Drive write', async () => {
		const world = await makeWorld();
		world.container.hooks.beforeUpload = async () => {
			world.container.loseAttempts();
		};
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		expect((await failureOf(prepareAndUpload(world.deps, ref))).code).toBe('ARCHIVE_NOT_FOUND');
		const reserved = (await publicationOf(simfileId))!.archiveFileId!;
		// Something other than this job now holds the reserved ID.
		world.fixture.addFile({
			id: reserved,
			name: 'foreign.zip',
			parents: [DEST],
			bytes: text('not ours'),
			mimeType: 'application/zip'
		});
		world.container.hooks.beforeUpload = undefined;

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('ARCHIVE_CONFLICT');
		expect(failure.retryable).toBe(false);
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(new TextDecoder().decode(world.fixture.entries.get(reserved)!.bytes!)).toBe(
			'not ours'
		);
	});

	it('a republish whose stored link changed after upload is not marked PUBLISHED', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await runJob(world, (await startJob(world, simfileId)).ref);
		const first = await simfileRow(simfileId);
		const archiveId = first!.google_drive_file_id!;
		world.fixture.setBytes(CHART, chartV2);
		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: first!.download_url
		});
		await prepareAndUpload(world.deps, ref);
		const writesBeforeBind = world.fixture.sessionStarts();
		const newer = driveDownloadUrl('newer-device-link');
		await setSimfileRow(simfileId, 'download_url', newer);

		const failure = await failureOf(verifyAndBind(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(world.fixture.sessionStarts()).toBe(writesBeforeBind);
		expect(await publicationOf(simfileId)).toMatchObject({ status: 'UPLOADING' });
		expect(await simfileRow(simfileId)).toMatchObject({
			download_url: newer,
			google_drive_file_id: archiveId,
			is_published: 1
		});
	});

	it('a republish whose archive changed after upload is not marked PUBLISHED', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const first = await startJob(world, simfileId);
		await runJob(world, first.ref);
		const archive = await simfileRow(simfileId);
		const archiveId = archive!.google_drive_file_id!;
		world.fixture.setBytes(CHART, chartV2);
		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: archive!.download_url
		});
		await prepareAndUpload(world.deps, ref);
		const writesBeforeBind = world.fixture.sessionStarts();
		world.fixture.setBytes(archiveId, text('edited in Drive after upload'));

		const failure = await failureOf(verifyAndBind(world.deps, ref));

		expect(failure.code).toBe('ARCHIVE_CONFLICT');
		expect(world.fixture.sessionStarts()).toBe(writesBeforeBind);
		expect(await publicationOf(simfileId)).toMatchObject({ status: 'UPLOADING' });
		expect(await simfileRow(simfileId)).toMatchObject({
			download_url: archive!.download_url,
			google_drive_file_id: archiveId
		});
	});

	it('does not reuse a reserved ZIP from a failed first publish once the song is bound to another archive', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const first = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, first.ref);
		await recordDrivePublicationFailure(world.env, first.ref, { code: 'INTERNAL_ERROR' });
		// The song gets bound to another archive after that failed first publish.
		const bound = 'bound-archive-1';
		world.fixture.addFile({
			id: bound,
			name: 'bound.zip',
			parents: [DEST],
			bytes: text('bound archive'),
			mimeType: 'application/zip'
		});
		await setSimfileRow(simfileId, 'google_drive_file_id', bound);
		await setSimfileRow(simfileId, 'download_url', driveDownloadUrl(bound));

		const second = await startJob(world, simfileId, {
			expectedDownloadUrl: driveDownloadUrl(bound)
		});

		expect(await publicationOf(simfileId)).toMatchObject({
			archiveFileId: bound,
			previousDriveFileId: bound
		});
		await runJob(world, second.ref);
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: bound,
			download_url: driveDownloadUrl(bound)
		});
	});

	it('a reserved ZIP deleted before bind fails with ARCHIVE_CONFLICT, so the next start reserves a new ID', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const first = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, first.ref);
		const reserved = (await publicationOf(simfileId))!.archiveFileId!;
		world.fixture.entries.delete(reserved);

		const failure = await failureOf(verifyAndBind(world.deps, first.ref));
		expect(failure.code).toBe('ARCHIVE_CONFLICT');
		await recordDrivePublicationFailure(world.env, first.ref, { code: failure.code });

		const second = await startJob(world, simfileId);
		await runJob(world, second.ref);

		const published = (await simfileRow(simfileId))!.google_drive_file_id!;
		expect(published).not.toBe(reserved);
		expect(await simfileRow(simfileId)).toMatchObject({
			download_url: driveDownloadUrl(published)
		});
	});

	it('a reserved ZIP deleted during packaging fails with ARCHIVE_CONFLICT and no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref, reserved } = await losePlannedArchive(world, simfileId);
		world.fixture.setBytes(CHART, chartV2);
		world.container.hooks.afterPackage = async () => {
			world.fixture.entries.delete(reserved);
		};
		const writesBefore = driveWrites(world.fixture).length;

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('ARCHIVE_CONFLICT');
		expect(driveWrites(world.fixture)).toHaveLength(writesBefore);
	});

	it('a reserved ZIP edited during packaging fails with ARCHIVE_CONFLICT and no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref, reserved } = await losePlannedArchive(world, simfileId);
		world.fixture.setBytes(CHART, chartV2);
		world.container.hooks.afterPackage = async () => {
			world.fixture.setBytes(reserved, text('edited in Drive during packaging'));
		};
		const writesBefore = driveWrites(world.fixture).length;

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('ARCHIVE_CONFLICT');
		expect(driveWrites(world.fixture)).toHaveLength(writesBefore);
	});
});

describe('CREATE_NEW on a bound ZIP (a new ZIP is offered only after ARCHIVE_GONE)', () => {
	/** Publishes the song once through the job, so it is bound to a public archive. */
	const publishFirst = async (world: World) => {
		const simfileId = await seedSong();
		await runJob(world, (await startJob(world, simfileId)).ref);
		const published = (await simfileRow(simfileId))!;
		return {
			simfileId,
			archiveId: published.google_drive_file_id!,
			link: published.download_url!
		};
	};

	/** Starts a plain job on the trashed bound ZIP and records its ARCHIVE_GONE failure. */
	const failAsGone = async (world: World, simfileId: number, link: string) => {
		const attempt = await startJob(world, simfileId, { expectedDownloadUrl: link });
		expect((await failureOf(prepareAndUpload(world.deps, attempt.ref))).code).toBe(
			'ARCHIVE_GONE'
		);
		await recordDrivePublicationFailure(world.env, attempt.ref, { code: 'ARCHIVE_GONE' });
	};

	it('a healthy bound song started with CREATE_NEW updates in place and keeps its link', async () => {
		const world = await makeWorld();
		const { simfileId, archiveId, link } = await publishFirst(world);
		world.fixture.setBytes(CHART, chartV2);
		const creates = world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/);

		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'CREATE_NEW'
		});
		await runJob(world, ref);

		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(creates);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: archiveId,
			download_url: link,
			is_published: 1
		});
	});

	it('a bound ZIP trashed in Drive fails with ARCHIVE_GONE and no Drive write', async () => {
		const world = await makeWorld();
		const { simfileId, archiveId, link } = await publishFirst(world);
		world.fixture.patch(archiveId, { trashed: true });
		const writesBefore = driveWrites(world.fixture).length;

		const { ref } = await startJob(world, simfileId, { expectedDownloadUrl: link });
		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('ARCHIVE_GONE');
		expect(driveWrites(world.fixture)).toHaveLength(writesBefore);
	});

	it('a bound ZIP deleted from Drive fails with ARCHIVE_GONE', async () => {
		const world = await makeWorld();
		const { simfileId, archiveId, link } = await publishFirst(world);
		world.fixture.entries.delete(archiveId);

		const { ref } = await startJob(world, simfileId, { expectedDownloadUrl: link });

		expect((await failureOf(prepareAndUpload(world.deps, ref))).code).toBe('ARCHIVE_GONE');
	});

	it('after ARCHIVE_GONE, a plain Retry updates the same ZIP once the owner restores it', async () => {
		const world = await makeWorld();
		const { simfileId, archiveId, link } = await publishFirst(world);
		world.fixture.patch(archiveId, { trashed: true });
		const first = await startJob(world, simfileId, { expectedDownloadUrl: link });
		expect((await failureOf(prepareAndUpload(world.deps, first.ref))).code).toBe(
			'ARCHIVE_GONE'
		);
		await recordDrivePublicationFailure(world.env, first.ref, { code: 'ARCHIVE_GONE' });
		world.fixture.patch(archiveId, { trashed: false });
		world.fixture.setBytes(CHART, chartV2);
		const creates = world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/);

		const retry = await startJob(world, simfileId, { expectedDownloadUrl: link });
		await runJob(world, retry.ref);

		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(creates);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: archiveId,
			download_url: link,
			is_published: 1
		});
	});

	it('CREATE_NEW gives a song whose bound ZIP is gone a new file and link, and leaves the old file alone', async () => {
		const world = await makeWorld();
		const { simfileId, archiveId, link } = await publishFirst(world);
		world.fixture.patch(archiveId, { trashed: true });
		await failAsGone(world, simfileId, link);
		const creates = world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/);

		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'CREATE_NEW'
		});
		expect(await publicationOf(simfileId)).toMatchObject({
			previousDriveFileId: archiveId,
			archiveFileId: null,
			makeVisible: 0
		});
		await runJob(world, ref);

		const newId = (await simfileRow(simfileId))!.google_drive_file_id!;
		expect(newId).not.toBe(archiveId);
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: newId,
			download_url: driveDownloadUrl(newId),
			is_published: 1
		});
		expect(world.fixture.requestCount('POST', /^\/upload\/drive\/v3\/files$/)).toBe(
			creates + 1
		);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(0);
		expect(
			driveWrites(world.fixture).filter((request) =>
				request.pathname.endsWith(`/${archiveId}`)
			)
		).toEqual([]);
		expect(
			archiveFiles(world.fixture)
				.map((file) => file.id)
				.sort()
		).toEqual([archiveId, newId].sort());
		expect(world.fixture.entries.get(archiveId)?.trashed).toBe(true);
	});

	it('a failed bind on CREATE_NEW, then Retry, leaves one new file and one new link', async () => {
		const world = await makeWorld();
		const { simfileId, archiveId, link } = await publishFirst(world);
		world.fixture.patch(archiveId, { trashed: true });
		await failAsGone(world, simfileId, link);
		const first = await startJob(world, simfileId, {
			expectedDownloadUrl: link,
			archive: 'CREATE_NEW'
		});
		await prepareAndUpload(world.deps, first.ref);
		const created = (await publicationOf(simfileId))!.archiveFileId!;
		failNextBatch = true;
		await expect(verifyAndBind(world.deps, first.ref)).rejects.toThrow('D1 unavailable');
		await recordDrivePublicationFailure(world.env, first.ref, { code: 'INTERNAL_ERROR' });
		const sessions = world.fixture.sessionStarts();

		const retry = await startJob(world, simfileId, { expectedDownloadUrl: link });
		await runJob(world, retry.ref);

		expect(world.fixture.sessionStarts()).toBe(sessions);
		expect(
			archiveFiles(world.fixture)
				.map((file) => file.id)
				.sort()
		).toEqual([archiveId, created].sort());
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: created,
			download_url: driveDownloadUrl(created),
			is_published: 1
		});
	});
});

describe('a reserved ZIP that Drive no longer lets this song write', () => {
	it.each([null, 'CREATE_NEW'] as const)(
		'an explicit start (archive: %s) after ARCHIVE_CONFLICT reserves a new ZIP and never touches the old one',
		async (archive) => {
			const world = await makeWorld();
			const simfileId = await seedSong();
			const first = await startJob(world, simfileId);
			await prepareAndUpload(world.deps, first.ref);
			const reserved = (await publicationOf(simfileId))!.archiveFileId!;
			failNextBatch = true;
			await expect(verifyAndBind(world.deps, first.ref)).rejects.toThrow('D1 unavailable');
			await recordDrivePublicationFailure(world.env, first.ref, { code: 'INTERNAL_ERROR' });
			// The owner trashes the ZIP the job made, so the job's next write would have to touch it.
			world.fixture.patch(reserved, { trashed: true });
			const trashedVersion = world.fixture.entries.get(reserved)!.version;

			const second = await startJob(world, simfileId, { archive });
			expect((await failureOf(prepareAndUpload(world.deps, second.ref))).code).toBe(
				'ARCHIVE_CONFLICT'
			);
			await recordDrivePublicationFailure(world.env, second.ref, {
				code: 'ARCHIVE_CONFLICT'
			});

			const explicit = await startJob(world, simfileId, { archive });
			await runJob(world, explicit.ref);

			const published = (await simfileRow(simfileId))!.google_drive_file_id!;
			expect(published).not.toBe(reserved);
			expect(await simfileRow(simfileId)).toMatchObject({
				download_url: driveDownloadUrl(published),
				is_published: 1
			});
			expect(
				driveWrites(world.fixture).filter((request) =>
					request.pathname.endsWith(`/${reserved}`)
				)
			).toEqual([]);
			expect(world.fixture.entries.get(reserved)).toMatchObject({
				trashed: true,
				version: trashedVersion
			});
		}
	);
});

describe('archive name sent to Drive', () => {
	it('cuts a long title so the ZIP name fits the container limit of 255 characters', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		// Astral characters are two UTF-16 units each, so a cut must not split one.
		await setSimfileRow(simfileId, 'title', '𝄞'.repeat(200));
		await runJob(world, (await startJob(world, simfileId)).ref);

		const [archive] = archiveFiles(world.fixture);
		expect(archive.name.length).toBeLessThanOrEqual(255);
		expect(archive.name.endsWith('.zip')).toBe(true);
		expect(() => encodeURIComponent(archive.name)).not.toThrow();
		expect(await simfileRow(simfileId)).toMatchObject({ is_published: 1 });
	});

	it.each(['', ' \n\t', '\u0007'])(
		'names a song whose title is %j simfile-<id>.zip',
		async (title) => {
			const world = await makeWorld();
			const simfileId = await seedSong();
			await setSimfileRow(simfileId, 'title', title);
			await runJob(world, (await startJob(world, simfileId)).ref);

			const [archive] = archiveFiles(world.fixture);
			expect(archive.name).toBe(`simfile-${simfileId}.zip`);
		}
	);
});

describe('token freshness and the attempt deadline', () => {
	it('a nearly expired token is refreshed before packaging starts, and the job publishes', async () => {
		const world = await makeWorld();
		const expiresAt = world.clock.now + 30_000;
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(expiresAt, ACCOUNT)
			.run();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		let refreshesBeforePackage = -1;
		world.container.hooks.beforePackage = async () => {
			refreshesBeforePackage = tokenRefreshes(world.fixture);
		};

		await runJob(world, ref);

		expect(refreshesBeforePackage).toBe(1);
		expect(tokenRefreshes(world.fixture)).toBe(1);
		expect(world.fixture.sessionStarts()).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({ is_published: 1 });
		const refreshed = await db
			.prepare('SELECT access_token_expires_at AS expiresAt FROM account WHERE id = ?')
			.bind(ACCOUNT)
			.first<{ expiresAt: number }>();
		expect(refreshed!.expiresAt).toBeGreaterThan(world.clock.now + 30 * 60 * 1000);
	});

	it('packaging that finishes after the attempt deadline makes no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			world.clock.now += DRIVE_PUBLICATION_ATTEMPT_MS + 1;
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('DEADLINE_EXCEEDED');
		expect(failure.retryable).toBe(true);
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('a deadline that passes during the pre-upload read makes no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await runJob(world, (await startJob(world, simfileId)).ref);
		const archive = await simfileRow(simfileId);
		const archiveId = archive!.google_drive_file_id!;
		world.fixture.setBytes(CHART, chartV2);
		const { ref } = await startJob(world, simfileId, {
			expectedDownloadUrl: archive!.download_url
		});
		// After packaging, the only read of the archive is the pre-upload check. Time passes during it.
		let packaged = false;
		world.container.hooks.afterPackage = async () => {
			packaged = true;
		};
		const readDrive = world.deps.fetchImpl;
		world.deps.fetchImpl = (input, init) => {
			if (packaged && new URL(input).pathname === `/drive/v3/files/${archiveId}`) {
				world.clock.now += DRIVE_PUBLICATION_ATTEMPT_MS + 1;
			}
			return readDrive(input, init);
		};
		const writesBefore = driveWrites(world.fixture).length;

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('DEADLINE_EXCEEDED');
		expect(driveWrites(world.fixture)).toHaveLength(writesBefore);
		expect(world.fixture.requestCount('PATCH', /^\/upload\/drive\/v3\/files\//)).toBe(0);
	});

	it('re-reads the grant once when another operation refreshes the token before the first target check', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		targetHook.beforeNextCheck = () => refreshStoredToken(world.fixture);

		await runJob(world, ref);

		expect(world.fixture.sessionStarts()).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({ is_published: 1 });
	});

	it('re-reads the grant once when another operation refreshes the token before the pre-upload check', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		world.container.hooks.afterPackage = async () => {
			targetHook.beforeNextCheck = () => refreshStoredToken(world.fixture);
		};

		await runJob(world, ref);

		expect(world.fixture.sessionStarts()).toBe(1);
		expect(await simfileRow(simfileId)).toMatchObject({ is_published: 1 });
	});

	it('still fails with TARGET_CHANGED when a refresh is followed by a changed destination', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		targetHook.beforeNextCheck = async () => {
			await refreshStoredToken(world.fixture);
			await db
				.prepare('UPDATE drive_backup_settings SET publish_folder_id = ? WHERE user_id = ?')
				.bind(DEST_TWO, OWNER)
				.run();
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('TARGET_CHANGED');
		expect(driveWrites(world.fixture)).toEqual([]);
	});

	it('stops with PERMISSION_REQUIRED when a refresh after packaging drops drive.file, with no Drive write', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		// Drive refuses the first call after packaging with 401, so the job refreshes its token,
		// and that refresh returns only drive.readonly.
		let packaged = false;
		const fetchDrive = world.deps.fetchImpl;
		world.deps.fetchImpl = async (input, init) => {
			const url = new URL(input);
			if (url.hostname === TOKEN_HOST) {
				return Response.json({
					access_token: world.fixture.accessToken,
					expires_in: 3600,
					scope: 'https://www.googleapis.com/auth/drive.readonly'
				});
			}
			if (packaged && url.pathname === '/drive/v3/files') {
				packaged = false;
				return Response.json({ error: { code: 401 } }, { status: 401 });
			}
			return fetchDrive(input, init);
		};
		world.container.hooks.afterPackage = async () => {
			packaged = true;
		};

		const failure = await failureOf(prepareAndUpload(world.deps, ref));

		expect(failure.code).toBe('PERMISSION_REQUIRED');
		expect(driveWrites(world.fixture)).toEqual([]);
		expect(archiveFiles(world.fixture)).toHaveLength(0);
	});

	it('stops with PERMISSION_REQUIRED when a refresh during verification drops drive.file, with nothing bound', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, ref);
		// Drive refuses the first read of verification with 401, and the refresh returns only drive.readonly.
		world.fixture.inject({
			method: 'GET',
			path: /^\/drive\/v3\/files\/source-folder-1$/,
			fault: { status: 401 }
		});
		const fetchDrive = world.deps.fetchImpl;
		world.deps.fetchImpl = async (input, init) =>
			new URL(input).hostname === TOKEN_HOST
				? Response.json({
						access_token: world.fixture.accessToken,
						expires_in: 3600,
						scope: 'https://www.googleapis.com/auth/drive.readonly'
					})
				: fetchDrive(input, init);
		const writesBefore = driveWrites(world.fixture).length;

		const failure = await failureOf(verifyAndBind(world.deps, ref));

		expect(failure.code).toBe('PERMISSION_REQUIRED');
		expect(driveWrites(world.fixture)).toHaveLength(writesBefore);
		expect(await publicationOf(simfileId)).toMatchObject({ status: 'UPLOADING' });
		expect(await simfileRow(simfileId)).toMatchObject({
			google_drive_file_id: null,
			download_url: null,
			is_published: 0
		});
	});
});

describe('lost Workflow instances', () => {
	it('an errored Workflow after two quiet minutes is marked JOB_LOST and frees the song', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await startJob(world, simfileId);
		world.workflow.get.mockResolvedValue({
			status: async () => ({ status: 'errored' })
		});
		const later = Date.now() + 3 * 60 * 1000;

		await expect(reconcileDrivePublicationJob(world.env, simfileId, () => later)).resolves.toBe(
			'lost'
		);

		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'FAILED',
			errorCode: 'JOB_LOST'
		});
		const again = await startDriveZipPublication(
			world.env,
			{ userId: OWNER, simfileId, expectedDownloadUrl: null, archive: null },
			() => later
		);
		expect(again.kind).toBe('started');
	});

	it('a Workflow that completes without a result is marked JOB_LOST', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await startJob(world, simfileId);
		world.workflow.get.mockResolvedValue({
			status: async () => ({ status: 'complete' })
		});

		await expect(
			reconcileDrivePublicationJob(world.env, simfileId, () => Date.now() + 3 * 60 * 1000)
		).resolves.toBe('lost');
		expect(await publicationOf(simfileId)).toMatchObject({ errorCode: 'JOB_LOST' });
	});

	it('a running Workflow keeps the job, and a recent row is not checked at all', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await startJob(world, simfileId);

		await expect(
			reconcileDrivePublicationJob(world.env, simfileId, () => Date.now() + 3 * 60 * 1000)
		).resolves.toBe('running');
		expect(world.workflow.get).toHaveBeenCalledTimes(1);

		await expect(
			reconcileDrivePublicationJob(world.env, simfileId, () => Date.now())
		).resolves.toBe('running');
		expect(world.workflow.get).toHaveBeenCalledTimes(1);
		expect(await publicationOf(simfileId)).toMatchObject({ status: 'PREPARING' });
	});
});

describe('container cleanup', () => {
	it('a job that fails before packaging starts makes no container cleanup call', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		await db
			.prepare('UPDATE dtx_files SET r2_key = ? WHERE simfile_id = ?')
			.bind('simfile-key/renamed.dtx', simfileId)
			.run();
		const { ref } = await startJob(world, simfileId);

		expect(await failureOf(prepareAndUpload(world.deps, ref))).toMatchObject({
			code: 'CATALOG_MISMATCH'
		});
		expect(world.container.operations).toEqual([]);
	});

	it('a busy container cannot hold a job past the cleanup limit', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		const cleanup = vi.fn(() => new Promise<void>(() => {}));
		const deps: DrivePublicationDeps = {
			...world.deps,
			cleanupWaitMs: 20,
			container: { ...world.container.client, cleanup }
		};

		await expect(prepareAndUpload(deps, ref)).resolves.toEqual({ status: 'uploaded' });
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(cleanup).toHaveBeenCalledWith({ attemptId: expect.any(String) });
	});
});

describe('bind guard against an absent row', () => {
	it('a bind for a job that is not the active one writes nothing', async () => {
		const world = await makeWorld();
		const simfileId = await seedSong();
		const { ref } = await startJob(world, simfileId);
		await prepareAndUpload(world.deps, ref);
		const grant = await (
			await import('../auth/driveToken')
		).selectOwnedGoogleAccount(world.env, OWNER, ACCOUNT);

		const outcome = await bindDrivePublication(db, {
			simfileId,
			jobId: 'not-the-active-job',
			userId: OWNER,
			grant: grant!,
			archiveFileId: (await publicationOf(simfileId))!.archiveFileId!,
			downloadUrl: driveDownloadUrl('whatever')
		});

		expect(outcome).toBe('refused');
		expect(await simfileRow(simfileId)).toMatchObject({ google_drive_file_id: null });
	});
});
