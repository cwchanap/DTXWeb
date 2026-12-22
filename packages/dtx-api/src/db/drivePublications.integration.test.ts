// @vitest-environment node
//
// HPA-1046 Task 4a: publication job queries and guards on real local D1
// (Miniflare, every migration applied). No Drive, Workflow or network is
// involved; the grant is a seeded dummy account row read back as the same
// snapshot runWithDriveToken would hand over.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import type { GoogleAccountRow } from '../auth/driveToken';
import {
	bindDrivePublication,
	decodeDrivePublicationErrorPaths,
	deleteSimfile,
	DRIVE_PUBLICATION_ERROR_PATH_LENGTH,
	DRIVE_PUBLICATION_ERROR_PATH_LIMIT,
	failDrivePublication,
	getDrivePublication,
	hasActiveDrivePublication,
	isDrivePublicationTargetCurrent,
	markDrivePublicationJobLost,
	setSimfileDriveSource,
	startDrivePublication,
	updateDrivePublicationProgress,
	updateSimfile,
	type DrivePublicationStartInput
} from './queries';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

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

const OWNER = 'owner-user-1';
const OTHER = 'other-user-2';
const ACCOUNT = 'google-account-row-1';
const ROOT = 'backup-root-1';
const SOURCE = 'source-folder-1';
const DEST = 'publish-folder-1';
const JOB = 'job-a';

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
});

afterAll(async () => {
	await mf.dispose();
});

const resetAndMigrate = async () => {
	await db.batch(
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
		].map((table) => db.prepare(`DROP TABLE IF EXISTS \`${table}\``))
	);
	for (const migration of MIGRATIONS) {
		await db.batch(migration.statements.map((stmt) => db.prepare(stmt)));
	}
};

const seedOwner = async (): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			'INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
		)
		.bind(OWNER, 'Owner', 'owner@example.com', now, now)
		.run();
	await db
		.prepare(
			`INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token,
			   id_token, access_token_expires_at, refresh_token_expires_at, scope, updated_at)
			 VALUES (?, 'google-sub-1', 'google', ?, 'enc-access-1', 'enc-refresh-1', 'id-token-1', ?, ?, ?, ?)`
		)
		.bind(
			ACCOUNT,
			OWNER,
			now + 3_600_000,
			now + 7 * 86_400_000,
			'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
			now
		)
		.run();
	await db
		.prepare(
			'INSERT INTO drive_backup_settings (user_id, google_account_row_id, backup_root_folder_id, publish_folder_id) VALUES (?, ?, ?, ?)'
		)
		.bind(OWNER, ACCOUNT, ROOT, DEST)
		.run();
};

/** Inserts a linked song with the given archive and public link. */
const seedSong = async (
	overrides: {
		googleDriveFileId?: string | null;
		downloadUrl?: string | null;
		isPublished?: 0 | 1;
		sourceFolderId?: string | null;
		userId?: string;
	} = {}
): Promise<number> => {
	const row = await db
		.prepare(
			`INSERT INTO simfiles (title, artist, bpm, user_id, is_published, download_url,
			   google_drive_file_id, google_drive_source_folder_id, updated_at)
			 VALUES ('Song', 'Artist', 150, ?, ?, ?, ?, ?, '2026-06-01T00:00:00.000Z') RETURNING id`
		)
		.bind(
			overrides.userId ?? OWNER,
			overrides.isPublished ?? 0,
			overrides.downloadUrl ?? null,
			overrides.googleDriveFileId ?? null,
			overrides.sourceFolderId === undefined ? SOURCE : overrides.sourceFolderId
		)
		.first<{ id: number }>();
	return row!.id;
};

const simfileRow = (simfileId: number) =>
	db
		.prepare(
			'SELECT is_published, download_url, google_drive_file_id, google_drive_source_folder_id, updated_at FROM simfiles WHERE id = ?'
		)
		.bind(simfileId)
		.first<{
			is_published: number;
			download_url: string | null;
			google_drive_file_id: string | null;
			google_drive_source_folder_id: string | null;
			updated_at: string;
		}>();

/** The owner's Google account as the Drive token path snapshots it. */
const grantFor = async (): Promise<GoogleAccountRow> => {
	const row = await db
		.prepare(
			`SELECT id, user_id, scope, access_token, refresh_token, id_token,
			        access_token_expires_at, refresh_token_expires_at, updated_at
			 FROM account WHERE id = ?`
		)
		.bind(ACCOUNT)
		.first<{
			id: string;
			user_id: string;
			scope: string | null;
			access_token: string | null;
			refresh_token: string | null;
			id_token: string | null;
			access_token_expires_at: number | null;
			refresh_token_expires_at: number | null;
			updated_at: number | null;
		}>();
	return {
		id: row!.id,
		userId: row!.user_id,
		scope: row!.scope,
		accessToken: row!.access_token,
		refreshToken: row!.refresh_token,
		idToken: row!.id_token,
		accessTokenExpiresAt:
			row!.access_token_expires_at === null ? null : new Date(row!.access_token_expires_at),
		refreshTokenExpiresAt:
			row!.refresh_token_expires_at === null ? null : new Date(row!.refresh_token_expires_at),
		updatedAt: row!.updated_at === null ? null : new Date(row!.updated_at)
	};
};

const startInput = (
	simfileId: number,
	overrides: Partial<DrivePublicationStartInput> = {}
): DrivePublicationStartInput => ({
	simfileId,
	userId: OWNER,
	jobId: JOB,
	googleAccountRowId: ACCOUNT,
	backupRootFolderId: ROOT,
	sourceFolderId: SOURCE,
	destinationFolderId: DEST,
	previousDriveFileId: null,
	expectedDownloadUrl: null,
	archiveFileId: null,
	expectedArchive: null,
	...overrides
});

const jobFor = async (simfileId: number, jobId = JOB, userId = OWNER) => ({
	simfileId,
	jobId,
	userId,
	grant: await grantFor()
});

const publicationOf = (simfileId: number) => getDrivePublication(db, simfileId);

const countRows = async (table: string): Promise<number> => {
	const row = await db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).first<{ cnt: number }>();
	return row!.cnt;
};

beforeEach(async () => {
	await resetAndMigrate();
	await seedOwner();
});

describe('startDrivePublication (real D1)', () => {
	it('records the snapshot and holds the lock for a first archive', async () => {
		const simfileId = await seedSong();

		const started = await startDrivePublication(db, startInput(simfileId));

		expect(started.kind).toBe('started');
		const row = await publicationOf(simfileId);
		expect(row).toMatchObject({
			jobId: JOB,
			userId: OWNER,
			status: 'PREPARING',
			googleAccountRowId: ACCOUNT,
			backupRootFolderId: ROOT,
			sourceFolderId: SOURCE,
			destinationFolderId: DEST,
			previousDriveFileId: null,
			previousDownloadUrl: null,
			archiveFileId: null,
			publishedAt: null,
			errorCode: null,
			makeVisible: 1
		});
		expect(await hasActiveDrivePublication(db, simfileId)).toBe(true);
	});

	it('lets exactly one of two concurrent starts win and leaves the other untouched', async () => {
		const simfileId = await seedSong();

		const results = await Promise.all([
			startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' })),
			startDrivePublication(db, startInput(simfileId, { jobId: 'job-b' }))
		]);

		expect(results.map((result) => result.kind).sort()).toEqual(['active', 'started']);
		const winner = results.find((result) => result.kind === 'started');
		expect(winner?.kind).toBe('started');
		expect((await publicationOf(simfileId))?.jobId).toBe(
			winner?.kind === 'started' ? winner.publication.jobId : ''
		);
		expect(await countRows('drive_publications')).toBe(1);
	});

	it('refuses a second start while the first job is active and keeps the first row', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));

		const second = await startDrivePublication(db, startInput(simfileId, { jobId: 'job-b' }));

		expect(second).toEqual({ kind: 'active' });
		expect((await publicationOf(simfileId))?.jobId).toBe('job-a');
	});

	it('starts again after a FAILED job only with the archive and destination the caller read', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));
		await updateDrivePublicationProgress(db, simfileId, 'job-a', {
			archiveFileId: 'reserved-1',
			pendingMd5: 'md5-a'
		});
		await failDrivePublication(db, simfileId, 'job-a', { errorCode: 'DRIVE_ERROR' });

		const sameDestination = await startDrivePublication(
			db,
			startInput(simfileId, {
				jobId: 'job-b',
				archiveFileId: 'reserved-1',
				expectedArchive: { archiveFileId: 'reserved-1', destinationFolderId: DEST }
			})
		);
		expect(sameDestination.kind).toBe('started');
		const afterSame = await publicationOf(simfileId);
		expect(afterSame).toMatchObject({ jobId: 'job-b', archiveFileId: 'reserved-1' });
		// The digest of the earlier attempt is kept for the retry decision.
		expect(afterSame?.pendingMd5).toBe('md5-a');
		expect(afterSame?.errorCode).toBeNull();

		await failDrivePublication(db, simfileId, 'job-b', { errorCode: 'DRIVE_ERROR' });
		const otherDestination = await startDrivePublication(
			db,
			startInput(simfileId, {
				jobId: 'job-c',
				destinationFolderId: 'publish-folder-2',
				expectedArchive: { archiveFileId: 'reserved-1', destinationFolderId: DEST }
			})
		);
		expect(otherDestination.kind).toBe('started');
		expect(await publicationOf(simfileId)).toMatchObject({
			jobId: 'job-c',
			destinationFolderId: 'publish-folder-2',
			archiveFileId: null
		});
	});

	it('starts again after a PUBLISHED job, keeping published_at and the archive', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));
		await updateDrivePublicationProgress(db, simfileId, 'job-a', { archiveFileId: 'arch-1' });
		expect(
			await bindDrivePublication(db, {
				simfileId,
				jobId: 'job-a',
				userId: OWNER,
				grant: await grantFor(),
				archiveFileId: 'arch-1',
				downloadUrl: 'https://drive.example/arch-1'
			})
		).toBe('bound');
		const committed = await publicationOf(simfileId);
		expect(committed?.publishedAt).toEqual(expect.any(String));

		const republish = await startDrivePublication(
			db,
			startInput(simfileId, {
				jobId: 'job-b',
				previousDriveFileId: 'arch-1',
				expectedDownloadUrl: 'https://drive.example/arch-1',
				archiveFileId: 'arch-1',
				expectedArchive: { archiveFileId: 'arch-1', destinationFolderId: DEST }
			})
		);

		expect(republish.kind).toBe('started');
		expect(await publicationOf(simfileId)).toMatchObject({
			jobId: 'job-b',
			status: 'PREPARING',
			archiveFileId: 'arch-1',
			publishedAt: committed?.publishedAt,
			makeVisible: 0
		});
	});

	it('refuses a start when the public link differs, comparing nulls as equal', async () => {
		const linked = await seedSong({
			downloadUrl: 'https://drive.example/a',
			sourceFolderId: 'source-linked'
		});
		const linkedInput = { sourceFolderId: 'source-linked' };
		expect(
			await startDrivePublication(
				db,
				startInput(linked, { ...linkedInput, expectedDownloadUrl: null })
			)
		).toEqual({ kind: 'target-changed' });
		expect(
			await startDrivePublication(
				db,
				startInput(linked, {
					...linkedInput,
					expectedDownloadUrl: 'https://drive.example/b'
				})
			)
		).toEqual({ kind: 'target-changed' });
		expect(await publicationOf(linked)).toBeNull();

		const unlinked = await seedSong({
			downloadUrl: null,
			sourceFolderId: 'source-unlinked'
		});
		const unlinkedInput = { sourceFolderId: 'source-unlinked' };
		expect(
			await startDrivePublication(
				db,
				startInput(unlinked, { ...unlinkedInput, expectedDownloadUrl: 'x' })
			)
		).toEqual({ kind: 'target-changed' });
		expect(
			await startDrivePublication(
				db,
				startInput(unlinked, { ...unlinkedInput, expectedDownloadUrl: null })
			)
		).toMatchObject({ kind: 'started' });
	});

	it('refuses a start when the approved archive or the backup source changed', async () => {
		const archived = await seedSong({
			googleDriveFileId: 'arch-2',
			downloadUrl: 'https://drive.example/arch-2'
		});
		expect(
			await startDrivePublication(
				db,
				startInput(archived, {
					previousDriveFileId: 'arch-1',
					expectedDownloadUrl: 'https://drive.example/arch-2'
				})
			)
		).toEqual({ kind: 'target-changed' });

		const relinked = await seedSong({ sourceFolderId: 'other-source' });
		expect(await startDrivePublication(db, startInput(relinked))).toEqual({
			kind: 'target-changed'
		});
		expect(await publicationOf(archived)).toBeNull();
		expect(await publicationOf(relinked)).toBeNull();
	});

	it('reports not-found for a missing or foreign song without writing', async () => {
		const foreign = await seedSong({ userId: OTHER });

		expect(await startDrivePublication(db, startInput(9999))).toEqual({ kind: 'not-found' });
		expect(await startDrivePublication(db, startInput(foreign))).toEqual({
			kind: 'not-found'
		});
		expect(await countRows('drive_publications')).toBe(0);
	});

	it('sets make_visible to 0 for a republish of a bound archive', async () => {
		const bound = await seedSong({
			googleDriveFileId: 'arch-1',
			downloadUrl: 'https://drive.example/arch-1'
		});

		const started = await startDrivePublication(
			db,
			startInput(bound, {
				previousDriveFileId: 'arch-1',
				expectedDownloadUrl: 'https://drive.example/arch-1'
			})
		);

		expect(started.kind).toBe('started');
		expect((await publicationOf(bound))?.makeVisible).toBe(0);
	});
});

describe('progress, failure and job-lost writes (real D1)', () => {
	it('writes progress only for the active job', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));

		expect(
			await updateDrivePublicationProgress(db, simfileId, 'job-a', {
				status: 'UPLOADING',
				archiveFileId: 'reserved-1',
				sourceFingerprint: 'fp-1',
				pendingMd5: 'md5-a'
			})
		).toBe(true);
		expect(
			await updateDrivePublicationProgress(db, simfileId, 'job-other', {
				status: 'PREPARING',
				pendingMd5: 'md5-stolen'
			})
		).toBe(false);

		expect(await publicationOf(simfileId)).toMatchObject({
			jobId: 'job-a',
			status: 'UPLOADING',
			archiveFileId: 'reserved-1',
			sourceFingerprint: 'fp-1',
			pendingMd5: 'md5-a'
		});
	});

	it('copies a verified digest into archive_md5 before pending_md5 is replaced, and only when it matches', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));
		await updateDrivePublicationProgress(db, simfileId, 'job-a', { pendingMd5: 'md5-a' });

		// The archive holds our first upload: keep it as the confirmed digest.
		await updateDrivePublicationProgress(db, simfileId, 'job-a', {
			verifiedMd5: 'md5-a',
			pendingMd5: 'md5-b'
		});
		expect(await publicationOf(simfileId)).toMatchObject({
			archiveMd5: 'md5-a',
			pendingMd5: 'md5-b'
		});

		// A digest that matches neither stored value must not replace the evidence.
		await updateDrivePublicationProgress(db, simfileId, 'job-a', {
			verifiedMd5: 'md5-zzz',
			pendingMd5: 'md5-c'
		});
		expect(await publicationOf(simfileId)).toMatchObject({
			archiveMd5: 'md5-a',
			pendingMd5: 'md5-c'
		});
	});

	it('records bounded, sanitized failure paths for the active job only', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));
		const paths = Array.from(
			{ length: 25 },
			(_, index) => `chart-${index}\u0007\n${'x'.repeat(300)}`
		);

		expect(await failDrivePublication(db, simfileId, 'job-b', { errorCode: 'X' })).toBe(false);
		expect(
			await failDrivePublication(db, simfileId, 'job-a', {
				errorCode: 'MISSING_REFERENCE',
				errorPaths: paths
			})
		).toBe(true);
		// Once FAILED, the same job can no longer change the row.
		expect(await failDrivePublication(db, simfileId, 'job-a', { errorCode: 'OTHER' })).toBe(
			false
		);

		const row = await publicationOf(simfileId);
		expect(row).toMatchObject({ status: 'FAILED', errorCode: 'MISSING_REFERENCE' });
		const recorded = decodeDrivePublicationErrorPaths(row!.errorPaths);
		expect(recorded.count).toBe(25);
		expect(recorded.paths).toHaveLength(DRIVE_PUBLICATION_ERROR_PATH_LIMIT);
		for (const path of recorded.paths) {
			expect(path.length).toBeLessThanOrEqual(DRIVE_PUBLICATION_ERROR_PATH_LENGTH);
			expect(path).not.toMatch(/\p{Cc}/u);
		}
	});

	it('marks JOB_LOST only while the same job is still active', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));

		expect(await markDrivePublicationJobLost(db, simfileId, 'job-b')).toBe(false);
		expect(await markDrivePublicationJobLost(db, simfileId, 'job-a')).toBe(true);
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'FAILED',
			errorCode: 'JOB_LOST'
		});
	});

	it('never overwrites a committed result with JOB_LOST', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: 'job-a' }));
		await updateDrivePublicationProgress(db, simfileId, 'job-a', { archiveFileId: 'arch-1' });
		await bindDrivePublication(db, {
			simfileId,
			jobId: 'job-a',
			userId: OWNER,
			grant: await grantFor(),
			archiveFileId: 'arch-1',
			downloadUrl: 'https://drive.example/arch-1'
		});
		const committed = await publicationOf(simfileId);
		expect(committed?.publishedAt).toEqual(expect.any(String));

		expect(await markDrivePublicationJobLost(db, simfileId, 'job-a')).toBe(false);
		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'PUBLISHED',
			errorCode: null,
			publishedAt: committed?.publishedAt
		});
	});
});

describe('guarded final bind (real D1)', () => {
	/** A first-archive job with its archive reserved, ready to bind. */
	const readyFirstArchive = async (): Promise<number> => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId, { jobId: JOB }));
		await updateDrivePublicationProgress(db, simfileId, JOB, {
			status: 'UPLOADING',
			archiveFileId: 'arch-1'
		});
		return simfileId;
	};

	const bindInput = async (
		simfileId: number,
		overrides: Partial<Parameters<typeof bindDrivePublication>[1]> = {}
	) => ({
		simfileId,
		jobId: JOB,
		userId: OWNER,
		grant: await grantFor(),
		archiveFileId: 'arch-1',
		downloadUrl: 'https://drive.example/arch-1',
		...overrides
	});

	it('commits the archive, public link and visibility for a first publication', async () => {
		const simfileId = await readyFirstArchive();

		expect(await bindDrivePublication(db, await bindInput(simfileId))).toBe('bound');

		expect(await publicationOf(simfileId)).toMatchObject({
			status: 'PUBLISHED',
			archiveFileId: 'arch-1',
			publishedAt: expect.any(String)
		});
		await expect(simfileRow(simfileId)).resolves.toMatchObject({
			is_published: 1,
			download_url: 'https://drive.example/arch-1',
			google_drive_file_id: 'arch-1'
		});
	});

	it('keeps a hidden song hidden on republish and writes only the archive and link', async () => {
		const simfileId = await seedSong({
			googleDriveFileId: 'arch-1',
			downloadUrl: 'https://drive.example/arch-1',
			isPublished: 0
		});
		await startDrivePublication(
			db,
			startInput(simfileId, {
				jobId: JOB,
				previousDriveFileId: 'arch-1',
				expectedDownloadUrl: 'https://drive.example/arch-1'
			})
		);
		await updateDrivePublicationProgress(db, simfileId, JOB, { archiveFileId: 'arch-1' });

		expect(
			await bindDrivePublication(
				db,
				await bindInput(simfileId, { downloadUrl: 'https://drive.example/arch-1?v=2' })
			)
		).toBe('bound');

		await expect(simfileRow(simfileId)).resolves.toMatchObject({
			is_published: 0,
			download_url: 'https://drive.example/arch-1?v=2',
			google_drive_file_id: 'arch-1'
		});
	});

	it('repeats a bind of a PUBLISHED job as a success that writes nothing', async () => {
		const simfileId = await readyFirstArchive();
		expect(await bindDrivePublication(db, await bindInput(simfileId))).toBe('bound');
		await db
			.prepare("UPDATE simfiles SET updated_at = '2026-07-07T07:07:07.000Z' WHERE id = ?")
			.bind(simfileId)
			.run();
		const marked = await simfileRow(simfileId);
		const committed = await publicationOf(simfileId);

		expect(
			await bindDrivePublication(
				db,
				await bindInput(simfileId, { downloadUrl: 'https://other' })
			)
		).toBe('already-bound');

		expect(await publicationOf(simfileId)).toEqual(committed);
		expect(await simfileRow(simfileId)).toEqual(marked);
	});

	type Refusal = {
		label: string;
		/** Job id the bind carries; defaults to the active job. */
		jobId?: string;
		mutate: (simfileId: number) => Promise<void>;
	};
	const run = (sql: string, ...values: unknown[]) =>
		db
			.prepare(sql)
			.bind(...values)
			.run();
	const refusals: Refusal[] = [
		{
			label: 'the job is no longer active',
			mutate: (simfileId) =>
				failDrivePublication(db, simfileId, JOB, { errorCode: 'DRIVE_ERROR' }).then(
					() => undefined
				)
		},
		{ label: 'the job id is not the active one', jobId: 'job-x', mutate: async () => {} },
		{
			label: 'the source folder changed',
			mutate: async (simfileId) => {
				await run(
					'UPDATE simfiles SET google_drive_source_folder_id = ? WHERE id = ?',
					'other-source',
					simfileId
				);
			}
		},
		{
			label: 'the approved archive ID changed',
			mutate: async (simfileId) => {
				await run(
					'UPDATE simfiles SET google_drive_file_id = ? WHERE id = ?',
					'arch-foreign',
					simfileId
				);
			}
		},
		{
			label: 'the approved public link changed',
			mutate: async (simfileId) => {
				await run(
					'UPDATE simfiles SET download_url = ? WHERE id = ?',
					'https://manual.example',
					simfileId
				);
			}
		},
		{
			label: 'the backup root changed',
			mutate: async () => {
				await run('UPDATE drive_backup_settings SET backup_root_folder_id = ?', 'root-2');
			}
		},
		{
			label: 'the destination changed',
			mutate: async () => {
				await run(
					'UPDATE drive_backup_settings SET publish_folder_id = ?',
					'publish-folder-2'
				);
			}
		},
		{
			label: 'the destination was cleared',
			mutate: async () => {
				await run('UPDATE drive_backup_settings SET publish_folder_id = NULL');
			}
		},
		{
			label: 'the same destination is selected again under a new root',
			mutate: async () => {
				await run(
					'UPDATE drive_backup_settings SET backup_root_folder_id = ?, publish_folder_id = NULL',
					'root-2'
				);
				await run('UPDATE drive_backup_settings SET publish_folder_id = ?', DEST);
			}
		},
		{
			label: 'the backup account changed',
			mutate: async () => {
				await run(
					'UPDATE drive_backup_settings SET google_account_row_id = ?',
					'google-account-row-2'
				);
			}
		},
		{
			label: 'the grant was rotated after the snapshot',
			mutate: async () => {
				await run(
					'UPDATE account SET access_token = ? WHERE id = ?',
					'enc-access-rotated',
					ACCOUNT
				);
			}
		}
	];

	it.each(refusals)('refuses the bind when $label, and writes nothing', async (refusal) => {
		const simfileId = await readyFirstArchive();
		const grant = await grantFor();
		await refusal.mutate(simfileId);
		const before = await simfileRow(simfileId);
		const beforeRow = await publicationOf(simfileId);

		const result = await bindDrivePublication(db, {
			simfileId,
			jobId: refusal.jobId ?? JOB,
			userId: OWNER,
			grant,
			archiveFileId: 'arch-1',
			downloadUrl: 'https://drive.example/arch-1'
		});

		expect(result).toBe('refused');
		expect(await simfileRow(simfileId)).toEqual(before);
		expect(await publicationOf(simfileId)).toEqual(beforeRow);
		expect(beforeRow?.status).not.toBe('PUBLISHED');
	});

	it('refuses the bind when the owner is no longer the job owner', async () => {
		const simfileId = await readyFirstArchive();

		expect(await bindDrivePublication(db, await bindInput(simfileId, { userId: OTHER }))).toBe(
			'refused'
		);
		expect((await publicationOf(simfileId))?.status).toBe('UPLOADING');
	});

	it('refuses the bind when the archive ID is not the one the job uploaded', async () => {
		const simfileId = await readyFirstArchive();

		expect(
			await bindDrivePublication(db, await bindInput(simfileId, { archiveFileId: 'arch-2' }))
		).toBe('refused');
		expect((await publicationOf(simfileId))?.status).toBe('UPLOADING');
	});

	it('answers the pre-upload check with the same predicate, and fails it once the destination moves', async () => {
		const simfileId = await readyFirstArchive();
		const job = await jobFor(simfileId);

		expect(await isDrivePublicationTargetCurrent(db, job)).toBe(true);
		await db
			.prepare('UPDATE drive_backup_settings SET publish_folder_id = ?')
			.bind('publish-folder-2')
			.run();
		expect(await isDrivePublicationTargetCurrent(db, job)).toBe(false);
	});

	it('keeps a first publication hidden when the owner hides the song during the job', async () => {
		const simfileId = await readyFirstArchive();
		expect((await publicationOf(simfileId))?.makeVisible).toBe(1);
		await updateSimfile(db, simfileId, { isPublished: false });

		expect(await bindDrivePublication(db, await bindInput(simfileId))).toBe('bound');

		expect((await publicationOf(simfileId))?.makeVisible).toBe(0);
		await expect(simfileRow(simfileId)).resolves.toMatchObject({
			is_published: 0,
			google_drive_file_id: 'arch-1'
		});
	});

	it('keeps a manually linked public song hidden when the owner hides it during its first job', async () => {
		const simfileId = await seedSong({
			isPublished: 1,
			downloadUrl: 'https://manual.example/song.zip'
		});
		await startDrivePublication(
			db,
			startInput(simfileId, {
				jobId: JOB,
				expectedDownloadUrl: 'https://manual.example/song.zip'
			})
		);
		await updateDrivePublicationProgress(db, simfileId, JOB, { archiveFileId: 'arch-1' });
		await updateSimfile(db, simfileId, { isPublished: false });

		await bindDrivePublication(db, await bindInput(simfileId));

		await expect(simfileRow(simfileId)).resolves.toMatchObject({
			is_published: 0,
			download_url: 'https://drive.example/arch-1'
		});
	});

	it('shows a first publication that the owner did not hide', async () => {
		const simfileId = await readyFirstArchive();
		await updateSimfile(db, simfileId, { title: 'Renamed' });

		expect((await publicationOf(simfileId))?.makeVisible).toBe(1);
		await bindDrivePublication(db, await bindInput(simfileId));
		await expect(simfileRow(simfileId)).resolves.toMatchObject({ is_published: 1 });
	});
});

describe('updateSimfile and publication visibility (real D1)', () => {
	it('an explicit hide clears make_visible in the same batch, and other edits keep it', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId));

		await updateSimfile(db, simfileId, { title: 'New title' });
		expect((await publicationOf(simfileId))?.makeVisible).toBe(1);

		await updateSimfile(db, simfileId, { isPublished: false });
		expect((await publicationOf(simfileId))?.makeVisible).toBe(0);
		await expect(simfileRow(simfileId)).resolves.toMatchObject({ is_published: 0 });
	});
});

describe('deleteSimfile publication guard (real D1)', () => {
	/** A song with a chart, chart score, score, R2 inventory row and publication row. */
	const seedChartedSong = async (): Promise<number> => {
		const simfileId = await seedSong({ isPublished: 1 });
		const chart = await db
			.prepare(
				"INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('BSC', 5, ?, 'k/bsc.dtx') RETURNING id"
			)
			.bind(simfileId)
			.first<{ id: number }>();
		const chartScore = await db
			.prepare(
				'INSERT INTO chart_scores (chart_id, user_id, play_count, clear_count, full_combo, max_combo) VALUES (?, ?, 1, 1, 0, 10) RETURNING id'
			)
			.bind(chart!.id, OWNER)
			.first<{ id: number }>();
		await db
			.prepare('INSERT INTO scores (chart_score_id, is_best, score) VALUES (?, 1, 1000)')
			.bind(chartScore!.id)
			.run();
		await db
			.prepare(
				"INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, 10, '2026-06-01T00:00:00.000Z')"
			)
			.bind(`${simfileId}/bsc.dtx`, simfileId)
			.run();
		return simfileId;
	};

	const childCounts = async () => ({
		simfiles: await countRows('simfiles'),
		dtxFiles: await countRows('dtx_files'),
		chartScores: await countRows('chart_scores'),
		scores: await countRows('scores'),
		simfileObjects: await countRows('simfile_objects'),
		drivePublications: await countRows('drive_publications')
	});

	it('refuses the whole batch while a publication holds the song, changing nothing', async () => {
		const simfileId = await seedChartedSong();
		await startDrivePublication(db, startInput(simfileId));
		const before = await childCounts();

		await expect(deleteSimfile(db, simfileId)).rejects.toThrow('Simfile publication is active');

		expect(await childCounts()).toEqual(before);
		expect(before).toEqual({
			simfiles: 1,
			dtxFiles: 1,
			chartScores: 1,
			scores: 1,
			simfileObjects: 1,
			drivePublications: 1
		});
	});

	it('refuses a delete that races a publication started after the caller checked', async () => {
		const simfileId = await seedChartedSong();
		// The caller's check saw no active job; a publication starts before the batch.
		expect(await hasActiveDrivePublication(db, simfileId)).toBe(false);
		await startDrivePublication(db, startInput(simfileId));

		await expect(deleteSimfile(db, simfileId)).rejects.toThrow('Simfile publication is active');
		expect(await countRows('scores')).toBe(1);
		expect(await countRows('simfiles')).toBe(1);
	});

	it('deletes the publication row with the song once no job holds it', async () => {
		const simfileId = await seedChartedSong();
		await startDrivePublication(db, startInput(simfileId));
		await failDrivePublication(db, simfileId, JOB, { errorCode: 'DRIVE_ERROR' });

		await deleteSimfile(db, simfileId);

		expect(await childCounts()).toEqual({
			simfiles: 0,
			dtxFiles: 0,
			chartScores: 0,
			scores: 0,
			simfileObjects: 0,
			drivePublications: 0
		});
	});

	it('still reports a missing song as not found', async () => {
		await expect(deleteSimfile(db, 424242)).rejects.toThrow('Simfile not found');
	});
});

describe('relink and unlink while a publication is active (real D1)', () => {
	it('refuses to change the source while a job holds the song, but confirms the same source', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId));

		await expect(
			setSimfileDriveSource(db, simfileId, OWNER, 'other-source', {
				expectedSourceFolderId: SOURCE
			})
		).rejects.toThrow('Simfile publication is active');
		await expect(
			setSimfileDriveSource(db, simfileId, OWNER, null, {
				expectedSourceFolderId: SOURCE
			})
		).rejects.toThrow('Simfile publication is active');
		expect((await simfileRow(simfileId))?.google_drive_source_folder_id).toBe(SOURCE);

		await expect(
			setSimfileDriveSource(db, simfileId, OWNER, SOURCE, {
				expectedSourceFolderId: SOURCE
			})
		).resolves.toMatchObject({ googleDriveSourceFolderId: SOURCE });
	});

	it('allows the unlink once the job has finished', async () => {
		const simfileId = await seedSong();
		await startDrivePublication(db, startInput(simfileId));
		await failDrivePublication(db, simfileId, JOB, { errorCode: 'DRIVE_ERROR' });

		await expect(
			setSimfileDriveSource(db, simfileId, OWNER, null, {
				expectedSourceFolderId: SOURCE
			})
		).resolves.toMatchObject({ googleDriveSourceFolderId: null });
	});
});
