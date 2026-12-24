// @vitest-environment node
//
// HPA-1046 Task 4c GraphQL tests for publishSimfile and simfilePublication on real
// local D1 (Miniflare, every migration applied). The Workflow binding is a stub:
// these operations only create the job row and its Workflow instance, so no Google
// request is made and none is expected.

import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import { makeCtx, makeEnv, runQuery } from './simfileTestHarness';
import { failDrivePublication, getDrivePublication } from '../db/queries';
import { DRIVE_READONLY_SCOPE } from '../auth/driveToken';
import type { Ctx } from '../context';
import type { Env } from '../env';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');
const OWNER = 'publish-owner';
const OTHER = 'publish-other';
const ACCOUNT = 'publish-account';
const OTHER_ACCOUNT = 'publish-other-account';
const ROOT = 'publish-root';
const DEST = 'publish-dest';
const FULL_SCOPE = `openid ${DRIVE_READONLY_SCOPE} https://www.googleapis.com/auth/drive.file`;
const BEARER = 'Bearer desktop-session-token';
const MANUAL_DRIVE_LINK = 'https://drive.google.com/uc?id=manual-zip-1';
const DROPBOX_LINK = 'https://www.dropbox.com/s/abc/song.zip?dl=1';
const BUCKET_URL = 'https://chart.example.com';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let mf: Miniflare;
let db: D1Database;
let env: Env;
let songCounter = 0;

/** Stub Workflow binding: create succeeds unless a test makes it fail. */
const workflow = {
	create: vi.fn(async (_options: unknown) => ({ id: 'workflow-instance' })),
	get: vi.fn(async (_id: string) => ({ status: async () => ({ status: 'running' }) }))
};

const ctxFor = (userId: string | null, overrides: Partial<Ctx> = {}): Ctx =>
	makeCtx({ user: userId ? { id: userId } : null, db, env, ...overrides });

const bearerCtx = (userId: string): Ctx =>
	ctxFor(userId, {
		request: new Request('http://test/graphql', { headers: { authorization: BEARER } })
	});

const insertUser = async (id: string): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			'INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
		)
		.bind(id, id, `${id}@example.com`, now, now)
		.run();
};

const insertAccount = async (rowId: string, userId: string, scope: string): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			`INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token,
			   id_token, access_token_expires_at, refresh_token_expires_at, scope, updated_at)
			 VALUES (?, ?, 'google', ?, 'access-token-1', 'refresh-token-1', NULL, ?, NULL, ?, ?)`
		)
		.bind(rowId, `subject-${rowId}`, userId, now + 3_600_000, scope, now)
		.run();
};

/** The owner has a backup root, an account with publishing scope and a public destination. */
const seedPublisher = async (
	options: { scope?: string; publishFolderId?: string | null } = {}
): Promise<void> => {
	await insertUser(OWNER);
	await insertUser(OTHER);
	await insertAccount(ACCOUNT, OWNER, options.scope ?? FULL_SCOPE);
	await insertAccount(OTHER_ACCOUNT, OTHER, FULL_SCOPE);
	await db
		.prepare(
			`INSERT INTO drive_backup_settings (user_id, google_account_row_id, backup_root_folder_id, publish_folder_id)
			 VALUES (?, ?, ?, ?)`
		)
		.bind(
			OWNER,
			ACCOUNT,
			ROOT,
			options.publishFolderId === undefined ? DEST : options.publishFolderId
		)
		.run();
};

type SongOptions = {
	downloadUrl?: string | null;
	googleDriveFileId?: string | null;
	sourceFolderId?: string | null;
	userId?: string;
};

const insertSong = async (options: SongOptions = {}): Promise<number> => {
	songCounter += 1;
	const sourceFolderId =
		options.sourceFolderId === undefined ? `source-${songCounter}` : options.sourceFolderId;
	const row = await db
		.prepare(
			`INSERT INTO simfiles (title, artist, bpm, user_id, is_published, download_url,
			   google_drive_file_id, google_drive_source_folder_id, updated_at)
			 VALUES ('Song', 'Artist', 150, ?, 0, ?, ?, ?, '2026-06-01T00:00:00.000Z') RETURNING id`
		)
		.bind(
			options.userId ?? OWNER,
			options.downloadUrl ?? null,
			options.googleDriveFileId ?? null,
			sourceFolderId
		)
		.first<{ id: number }>();
	return row!.id;
};

const publishMutation = `mutation($id: ID!, $expectedDownloadUrl: String, $archive: DrivePublishArchive) {
	publishSimfile(id: $id, expectedDownloadUrl: $expectedDownloadUrl, archive: $archive) {
		status errorCode errorPaths errorPathCount publishedAt canPublish isRepublish
	}
}`;

const statusQuery = `query($id: ID!) {
	simfilePublication(id: $id) {
		status errorCode errorPaths errorPathCount publishedAt canPublish isRepublish
	}
}`;

const publish = (
	ctx: Ctx,
	id: number,
	variables: { expectedDownloadUrl?: string | null; archive?: string } = {}
) => runQuery(ctx, { query: publishMutation, variables: { id: String(id), ...variables } });

const readStatus = (ctx: Ctx, id: number) =>
	runQuery(ctx, { query: statusQuery, variables: { id: String(id) } });

const publicationRow = (simfileId: number) => getDrivePublication(db, simfileId);

const ageJob = async (simfileId: number, minutes: number): Promise<void> => {
	const updatedAt = new Date(Date.now() - minutes * 60_000).toISOString();
	await db
		.prepare('UPDATE drive_publications SET updated_at = ? WHERE simfile_id = ?')
		.bind(updatedAt, simfileId)
		.run();
};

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
	const statements = readdirSync(MIGRATIONS_DIR)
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
	await db.batch(statements.map((statement) => db.prepare(statement)));
	env = {
		...makeEnv(),
		DB: db,
		PUBLISH_DRIVE_ZIP_WORKFLOW: workflow
	} as unknown as Env;
});

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM drive_publications'),
		db.prepare('DELETE FROM drive_backup_settings'),
		db.prepare('DELETE FROM simfiles'),
		db.prepare('DELETE FROM account'),
		db.prepare('DELETE FROM "user"')
	]);
	workflow.create.mockReset();
	workflow.create.mockImplementation(async () => ({ id: 'workflow-instance' }));
	workflow.get.mockReset();
	workflow.get.mockImplementation(async () => ({
		status: async () => ({ status: 'running' })
	}));
	await seedPublisher();
});

afterAll(async () => {
	await mf.dispose();
});

describe('publishSimfile: starting a publication', () => {
	it('starts a first publication, returns PREPARING and creates one Workflow instance', async () => {
		const simfileId = await insertSong();
		const result = await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });

		expect(result.errors).toBeUndefined();
		expect(result.data?.publishSimfile).toEqual({
			status: 'PREPARING',
			errorCode: null,
			errorPaths: [],
			errorPathCount: 0,
			publishedAt: null,
			canPublish: false,
			isRepublish: false
		});
		expect(workflow.create).toHaveBeenCalledTimes(1);
		const [instance] = workflow.create.mock.calls[0] as unknown as [
			{ id: string; params: { jobId: string; simfileId: number; userId: string } }
		];
		expect(instance.params).toEqual({ jobId: instance.id, simfileId, userId: OWNER });
		const row = await publicationRow(simfileId);
		expect(row).toMatchObject({ status: 'PREPARING', jobId: instance.id, makeVisible: 1 });
	});

	it.each([
		['a cookie session', () => ctxFor(OWNER)],
		['a Bearer token', () => bearerCtx(OWNER)]
	])('allows %s', async (_label, makeContext) => {
		const simfileId = await insertSong();
		const result = await publish(makeContext(), simfileId, { expectedDownloadUrl: null });
		expect(result.errors).toBeUndefined();
		expect(result.data?.publishSimfile).toMatchObject({ status: 'PREPARING' });
	});

	it('reports isRepublish for a bound archive and keeps it in place', async () => {
		const simfileId = await insertSong({
			downloadUrl: 'https://drive.google.com/uc?id=bound-1',
			googleDriveFileId: 'bound-1'
		});
		const result = await publish(ctxFor(OWNER), simfileId, {
			expectedDownloadUrl: 'https://drive.google.com/uc?id=bound-1'
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.publishSimfile).toMatchObject({
			status: 'PREPARING',
			isRepublish: true
		});
		await expect(publicationRow(simfileId)).resolves.toMatchObject({
			previousDriveFileId: 'bound-1',
			archiveFileId: 'bound-1'
		});
	});

	it('accepts an R2 bucket URL the app does not show, because the owner was shown null', async () => {
		const simfileId = await insertSong({ downloadUrl: `${BUCKET_URL}/12/bass.ogg` });
		const ctx = ctxFor(OWNER, { env: { ...env, PUBLIC_SIMFILE_BUCKET_URL: BUCKET_URL } });
		const result = await publish(ctx, simfileId, { expectedDownloadUrl: null });
		expect(result.errors).toBeUndefined();
		expect(result.data?.publishSimfile).toMatchObject({ status: 'PREPARING' });
		expect(workflow.create).toHaveBeenCalledTimes(1);
	});

	it('refuses when the stored link is not the one the owner was shown, and writes nothing', async () => {
		const simfileId = await insertSong({ downloadUrl: DROPBOX_LINK });
		const result = await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		expect(result.errors?.[0]?.extensions?.code).toBe('TARGET_CHANGED');
		expect(workflow.create).not.toHaveBeenCalled();
		await expect(publicationRow(simfileId)).resolves.toBeNull();
	});

	it('refuses an expectedDownloadUrl that differs from the stored link', async () => {
		const simfileId = await insertSong({ downloadUrl: DROPBOX_LINK });
		const result = await publish(ctxFor(OWNER), simfileId, {
			expectedDownloadUrl: 'https://www.dropbox.com/s/other/song.zip'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('TARGET_CHANGED');
		expect(workflow.create).not.toHaveBeenCalled();
	});

	it('requires expectedDownloadUrl to be sent, even as null', async () => {
		const simfileId = await insertSong();
		const result = await runQuery(ctxFor(OWNER), {
			query: `mutation { publishSimfile(id: "${simfileId}") { status } }`
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(workflow.create).not.toHaveBeenCalled();
	});

	it('shows a manual Drive ZIP link as needing an archive choice, then replaces it on request', async () => {
		const simfileId = await insertSong({ downloadUrl: MANUAL_DRIVE_LINK });
		const asked = await publish(ctxFor(OWNER), simfileId, {
			expectedDownloadUrl: MANUAL_DRIVE_LINK
		});
		expect(asked.errors?.[0]?.extensions?.code).toBe('ARCHIVE_CHOICE_REQUIRED');
		expect(workflow.create).not.toHaveBeenCalled();

		const replaced = await publish(ctxFor(OWNER), simfileId, {
			expectedDownloadUrl: MANUAL_DRIVE_LINK,
			archive: 'REPLACE_LINKED'
		});
		expect(replaced.errors).toBeUndefined();
		expect(replaced.data?.publishSimfile).toMatchObject({
			status: 'PREPARING',
			isRepublish: false
		});
	});

	it('refuses REPLACE_LINKED when the stored link is not a Drive ZIP link', async () => {
		const simfileId = await insertSong({ downloadUrl: DROPBOX_LINK });
		const result = await publish(ctxFor(OWNER), simfileId, {
			expectedDownloadUrl: DROPBOX_LINK,
			archive: 'REPLACE_LINKED'
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(workflow.create).not.toHaveBeenCalled();
	});

	it('refuses a second start while a job holds the song with CONFLICT', async () => {
		const simfileId = await insertSong();
		await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		const second = await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		expect(second.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(workflow.create).toHaveBeenCalledTimes(1);
	});

	it('returns FAILED with WORKFLOW_UNAVAILABLE when the Workflow cannot be created', async () => {
		workflow.create.mockImplementation(async () => {
			throw new Error('workflow service down');
		});
		const simfileId = await insertSong();
		const result = await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		expect(result.errors).toBeUndefined();
		expect(result.data?.publishSimfile).toMatchObject({
			status: 'FAILED',
			errorCode: 'WORKFLOW_UNAVAILABLE',
			canPublish: true
		});
	});

	it('returns NOT_FOUND for a song that does not exist', async () => {
		const result = await publish(ctxFor(OWNER), 999_999, { expectedDownloadUrl: null });
		expect(result.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
	});

	it('is closed to other owners and to anonymous callers', async () => {
		const simfileId = await insertSong();
		const other = await publish(ctxFor(OTHER), simfileId, { expectedDownloadUrl: null });
		expect(other.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		const anonymous = await publish(ctxFor(null), simfileId, { expectedDownloadUrl: null });
		expect(anonymous.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(workflow.create).not.toHaveBeenCalled();
	});

	it('reports SETUP_REQUIRED without a backup source or a public publish folder', async () => {
		const noSource = await insertSong({ sourceFolderId: null });
		const noSourceResult = await publish(ctxFor(OWNER), noSource, {
			expectedDownloadUrl: null
		});
		expect(noSourceResult.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');

		await db
			.prepare('UPDATE drive_backup_settings SET publish_folder_id = NULL WHERE user_id = ?')
			.bind(OWNER)
			.run();
		const noFolder = await insertSong();
		const noFolderResult = await publish(ctxFor(OWNER), noFolder, {
			expectedDownloadUrl: null
		});
		expect(noFolderResult.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');
		expect(workflow.create).not.toHaveBeenCalled();
	});

	it('reports PERMISSION_REQUIRED when the grant lacks drive.file', async () => {
		await db
			.prepare('UPDATE account SET scope = ? WHERE id = ?')
			.bind(`openid ${DRIVE_READONLY_SCOPE}`, ACCOUNT)
			.run();
		const simfileId = await insertSong();
		const result = await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		expect(result.errors?.[0]?.extensions?.code).toBe('PERMISSION_REQUIRED');
		expect(workflow.create).not.toHaveBeenCalled();
	});
});

describe('simfilePublication: status', () => {
	it('is null for a song that does not exist', async () => {
		const result = await readStatus(ctxFor(OWNER), 999_999);
		expect(result.errors).toBeUndefined();
		expect(result.data?.simfilePublication).toBeNull();
	});

	it('reports no publication yet, and canPublish when setup is complete', async () => {
		const simfileId = await insertSong();
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toEqual({
			status: null,
			errorCode: null,
			errorPaths: [],
			errorPathCount: 0,
			publishedAt: null,
			canPublish: true,
			isRepublish: false
		});
		expect(workflow.get).not.toHaveBeenCalled();
	});

	it('reports canPublish false while the publish folder is not set', async () => {
		await db
			.prepare('UPDATE drive_backup_settings SET publish_folder_id = NULL WHERE user_id = ?')
			.bind(OWNER)
			.run();
		const simfileId = await insertSong();
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toMatchObject({ status: null, canPublish: false });
	});

	it('reports isRepublish for a bound archive', async () => {
		const simfileId = await insertSong({ googleDriveFileId: 'bound-2' });
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toMatchObject({ isRepublish: true });
	});

	it('reports a running job as it is, without a Workflow check while the row is recent', async () => {
		const simfileId = await insertSong();
		await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toMatchObject({
			status: 'PREPARING',
			canPublish: false
		});
		expect(workflow.get).not.toHaveBeenCalled();
	});

	it('keeps a stale job whose Workflow is still running', async () => {
		const simfileId = await insertSong();
		await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		await ageJob(simfileId, 3);
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toMatchObject({ status: 'PREPARING' });
		expect(workflow.get).toHaveBeenCalledTimes(1);
	});

	it.each([
		['errored', 'errored'],
		['terminated', 'terminated'],
		['complete', 'complete']
	])(
		'marks a stale job whose Workflow is %s as JOB_LOST, and frees the song',
		async (_label, workflowStatus) => {
			workflow.get.mockImplementation(async () => ({
				status: async () => ({ status: workflowStatus })
			}));
			const simfileId = await insertSong();
			await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
			await ageJob(simfileId, 3);

			const result = await readStatus(ctxFor(OWNER), simfileId);
			expect(result.errors).toBeUndefined();
			expect(result.data?.simfilePublication).toMatchObject({
				status: 'FAILED',
				errorCode: 'JOB_LOST',
				canPublish: true
			});

			const retry = await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
			expect(retry.errors).toBeUndefined();
			expect(retry.data?.publishSimfile).toMatchObject({ status: 'PREPARING' });
		}
	);

	it('marks a stale job whose Workflow instance no longer exists as JOB_LOST', async () => {
		workflow.get.mockImplementation(async () => {
			throw new Error('instance not found');
		});
		const simfileId = await insertSong();
		await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		await ageJob(simfileId, 3);
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toMatchObject({
			status: 'FAILED',
			errorCode: 'JOB_LOST'
		});
	});

	it('returns the publication time of the last successful publish', async () => {
		const simfileId = await insertSong({ googleDriveFileId: 'bound-3' });
		await db
			.prepare(
				`INSERT INTO drive_publications (simfile_id, job_id, user_id, status, google_account_row_id,
				   backup_root_folder_id, source_folder_id, destination_folder_id, published_at)
				 VALUES (?, 'job-done', ?, 'PUBLISHED', ?, ?, 'source', ?, '2026-06-02T10:00:00.000Z')`
			)
			.bind(simfileId, OWNER, ACCOUNT, ROOT, DEST)
			.run();
		const result = await readStatus(ctxFor(OWNER), simfileId);
		expect(result.data?.simfilePublication).toMatchObject({
			status: 'PUBLISHED',
			publishedAt: '2026-06-02T10:00:00.000Z',
			canPublish: true
		});
	});

	it('returns at most 20 error paths of 200 safe characters, with the total count', async () => {
		const simfileId = await insertSong();
		await publish(ctxFor(OWNER), simfileId, { expectedDownloadUrl: null });
		const job = await publicationRow(simfileId);
		const paths = Array.from(
			{ length: 25 },
			(_, index) => `folder-${index}/${'x'.repeat(260)}\u0007`
		);
		await failDrivePublication(db, simfileId, job!.jobId, {
			errorCode: 'SOURCE_CHANGED',
			errorPaths: paths
		});

		const result = await readStatus(ctxFor(OWNER), simfileId);
		const publication = result.data?.simfilePublication as {
			status: string;
			errorCode: string;
			errorPaths: string[];
			errorPathCount: number;
		};
		expect(publication).toMatchObject({
			status: 'FAILED',
			errorCode: 'SOURCE_CHANGED',
			errorPathCount: 25
		});
		expect(publication.errorPaths).toHaveLength(20);
		for (const path of publication.errorPaths) {
			expect(Array.from(path)).toHaveLength(200);
			expect(path).not.toMatch(/\p{Cc}/u);
		}
	});

	it('is closed to other owners and to anonymous callers', async () => {
		const simfileId = await insertSong();
		const other = await readStatus(ctxFor(OTHER), simfileId);
		expect(other.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		const anonymous = await readStatus(ctxFor(null), simfileId);
		expect(anonymous.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('is allowed with a Bearer token', async () => {
		const simfileId = await insertSong();
		const result = await readStatus(bearerCtx(OWNER), simfileId);
		expect(result.errors).toBeUndefined();
		expect(result.data?.simfilePublication).toMatchObject({ canPublish: true });
	});
});

describe('simfilePublication: archive for authorization and the stored code enum', () => {
	const archiveQuery = `query($id: ID!) {
	simfilePublication(id: $id) { errorCode archiveFileId }
}`;

	it('returns the linked archive ID only when the job stopped for authorization', async () => {
		const unauthorized = await insertSong({ downloadUrl: MANUAL_DRIVE_LINK });
		await publish(ctxFor(OWNER), unauthorized, {
			expectedDownloadUrl: MANUAL_DRIVE_LINK,
			archive: 'REPLACE_LINKED'
		});
		await failDrivePublication(db, unauthorized, (await publicationRow(unauthorized))!.jobId, {
			errorCode: 'ARCHIVE_NOT_AUTHORIZED'
		});
		const unavailable = await insertSong({ downloadUrl: MANUAL_DRIVE_LINK });
		await publish(ctxFor(OWNER), unavailable, {
			expectedDownloadUrl: MANUAL_DRIVE_LINK,
			archive: 'REPLACE_LINKED'
		});
		await failDrivePublication(db, unavailable, (await publicationRow(unavailable))!.jobId, {
			errorCode: 'DRIVE_UNAVAILABLE'
		});

		const blocked = await runQuery(ctxFor(OWNER), {
			query: archiveQuery,
			variables: { id: String(unauthorized) }
		});
		expect(blocked.errors).toBeUndefined();
		expect(blocked.data?.simfilePublication).toEqual({
			errorCode: 'ARCHIVE_NOT_AUTHORIZED',
			archiveFileId: 'manual-zip-1'
		});

		const failed = await runQuery(ctxFor(OWNER), {
			query: archiveQuery,
			variables: { id: String(unavailable) }
		});
		expect(failed.data?.simfilePublication).toEqual({
			errorCode: 'DRIVE_UNAVAILABLE',
			archiveFileId: null
		});

		const stranger = await runQuery(ctxFor(OTHER), {
			query: archiveQuery,
			variables: { id: String(unauthorized) }
		});
		expect(stranger.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('stops naming the archive once the song links to another URL or to none', async () => {
		const simfileId = await insertSong({ downloadUrl: MANUAL_DRIVE_LINK });
		await publish(ctxFor(OWNER), simfileId, {
			expectedDownloadUrl: MANUAL_DRIVE_LINK,
			archive: 'REPLACE_LINKED'
		});
		await failDrivePublication(db, simfileId, (await publicationRow(simfileId))!.jobId, {
			errorCode: 'ARCHIVE_NOT_AUTHORIZED'
		});

		for (const downloadUrl of [DROPBOX_LINK, null]) {
			await db
				.prepare('UPDATE simfiles SET download_url = ? WHERE id = ?')
				.bind(downloadUrl, simfileId)
				.run();
			const result = await runQuery(ctxFor(OWNER), {
				query: archiveQuery,
				variables: { id: String(simfileId) }
			});
			expect(result.errors).toBeUndefined();
			expect(result.data?.simfilePublication).toEqual({
				errorCode: 'ARCHIVE_NOT_AUTHORIZED',
				archiveFileId: null
			});
		}
	});

	it('lists only the codes a job can store, without the ones it remaps first', async () => {
		const result = await runQuery(ctxFor(OWNER), {
			query: `{ __type(name: "DrivePublicationErrorCode") { enumValues { name } } }`
		});
		const names = (result.data?.__type as { enumValues: { name: string }[] }).enumValues.map(
			(value) => value.name
		);

		expect(names).toEqual(expect.arrayContaining(['ARCHIVE_NOT_AUTHORIZED', 'INTERNAL_ERROR']));
		for (const code of [
			'SOURCE_NOT_FOUND',
			'SOURCE_SIZE_MISMATCH',
			'SOURCE_MD5_MISMATCH',
			'DRIVE_ACCESS_DENIED',
			'DRIVE_NOT_FOUND',
			'DRIVE_UNAUTHORIZED'
		]) {
			expect(names).not.toContain(code);
		}
	});
});
