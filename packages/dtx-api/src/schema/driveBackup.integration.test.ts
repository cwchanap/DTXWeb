// @vitest-environment node
//
// HPA-1191 Task 1 GraphQL integration tests: real Miniflare D1 (all
// migrations applied) + real owner-only schema resolvers + the real
// trusted token path (seeded encrypted dummy tokens, local decrypt) with
// Google Drive reads served by an in-process mocked transport. No network
// and no real credentials are involved; no fake Drive server is run.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Miniflare } from 'miniflare';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTokenUtil } from 'better-auth/oauth2';
import type { D1Database } from '@cloudflare/workers-types';
import { makeCtx, makeEnv, runQuery } from './simfileTestHarness';
import { getDriveBackupSettings, getSimfile, upsertDriveBackupSettings } from '../db/queries';
import { DRIVE_READONLY_SCOPE } from '../auth/driveToken';
import type { Ctx } from '../context';
import type { Env } from '../env';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'd1-migrations');
const SECRET = 'test-secret-for-drive-backup-integration';
const OWNER_ID = 'owner-1';
const OTHER_ID = 'other-1';
const NOSCOPE_ID = 'noscope-1';
const PLAIN_ID = 'plain-1';
const OWNER_ROW = 'google-row-owner';
const OTHER_ROW = 'google-row-other';
const NOSCOPE_ROW = 'google-row-noscope';
const DUMMY_ACCESS = 'dummy-access-token';
const DUMMY_REFRESH = 'dummy-refresh-token';

type DriveEntry = {
	id: string;
	name: string;
	mimeType: string;
	trashed: boolean;
	parents: string[];
};

let mf: Miniflare;
let db: D1Database;
let env: Env;
let encryptedAccess = '';
let encryptedRefresh = '';
let driveEntries = new Map<string, DriveEntry>();
let driveFetchHook: ((url: string) => Promise<void>) | null = null;
let linkedSongId = 0;
let unlinkedSongId = 0;
let movedSongId = 0;
let trashedSongId = 0;
let otherSongId = 0;
let dupSongId = 0;

const FOLDER = 'application/vnd.google-apps.folder';

const driveFetch = async (input: string): Promise<Response> => {
	const url = String(input);
	if (url.startsWith('https://oauth2.googleapis.com/token')) {
		return Response.json({ access_token: 'refreshed-dummy-access', expires_in: 3600 });
	}
	if (driveFetchHook) await driveFetchHook(url);
	const parsed = new URL(url);
	const parts = parsed.pathname.split('/').filter(Boolean);
	// /drive/v3/files[/<id>]
	if (parts[0] !== 'drive' || parts[2] !== 'files') {
		return new Response('{}', { status: 404 });
	}
	if (parts[3]) {
		const entry = driveEntries.get(decodeURIComponent(parts[3]));
		if (!entry) {
			return Response.json(
				{ error: { code: 404, message: 'File not found' } },
				{ status: 404 }
			);
		}
		return Response.json(entry);
	}
	const query = parsed.searchParams.get('q') ?? '';
	const pageSize = Number(parsed.searchParams.get('pageSize') ?? '1000');
	const pageToken = parsed.searchParams.get('pageToken');
	const offset = pageToken ? Number(pageToken.replace('offset-', '')) : 0;
	let children: DriveEntry[];
	const parentMatch = /'((?:\\.|[^'])*)' in parents/.exec(query);
	if (parentMatch) {
		const parentId = parentMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
		children = [...driveEntries.values()].filter(
			(entry) => entry.parents.includes(parentId) && !entry.trashed
		);
	} else {
		children = [...driveEntries.values()].filter((entry) => !entry.trashed);
	}
	const page = children.slice(offset, offset + pageSize);
	const nextOffset = offset + page.length;
	return Response.json({
		files: page,
		...(nextOffset < children.length ? { nextPageToken: `offset-${nextOffset}` } : {})
	});
};

const seedDrive = (): void => {
	driveEntries = new Map<string, DriveEntry>([
		[
			'root-1',
			{ id: 'root-1', name: 'Backup Root', mimeType: FOLDER, trashed: false, parents: [] }
		],
		[
			'root-2',
			{ id: 'root-2', name: 'Other Root', mimeType: FOLDER, trashed: false, parents: [] }
		],
		[
			'artist-1',
			{
				id: 'artist-1',
				name: 'Artist One',
				mimeType: FOLDER,
				trashed: false,
				parents: ['root-1']
			}
		],
		[
			'song-1',
			{
				id: 'song-1',
				name: 'Song One',
				mimeType: FOLDER,
				trashed: false,
				parents: ['artist-1']
			}
		],
		[
			'song-2',
			{
				id: 'song-2',
				name: 'Song Two',
				mimeType: FOLDER,
				trashed: false,
				parents: ['artist-1']
			}
		],
		[
			'outside-1',
			{ id: 'outside-1', name: 'Outside Song', mimeType: FOLDER, trashed: false, parents: [] }
		],
		[
			'trashed-1',
			{
				id: 'trashed-1',
				name: 'Old Song',
				mimeType: FOLDER,
				trashed: true,
				parents: ['artist-1']
			}
		],
		[
			'file-1',
			{
				id: 'file-1',
				name: 'A File',
				mimeType: 'text/plain',
				trashed: false,
				parents: ['artist-1']
			}
		],
		[
			'dup-nfc',
			{
				id: 'dup-nfc',
				name: 'Café'.normalize('NFC'),
				mimeType: FOLDER,
				trashed: false,
				parents: ['root-1']
			}
		],
		[
			'dup-nfd',
			{
				id: 'dup-nfd',
				name: 'Café'.normalize('NFD'),
				mimeType: FOLDER,
				trashed: false,
				parents: ['root-1']
			}
		]
	]);
};

const insertUser = async (id: string, email: string): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			'INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
		)
		.bind(id, id, email, now, now)
		.run();
};

const insertGoogleAccount = async (
	rowId: string,
	userId: string,
	scope: string | null
): Promise<void> => {
	const now = Date.now();
	await db
		.prepare(
			`INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token,
				id_token, access_token_expires_at, refresh_token_expires_at, scope, password, created_at, updated_at)
			 VALUES (?, ?, 'google', ?, ?, ?, NULL, ?, NULL, ?, NULL, ?, ?)`
		)
		.bind(
			rowId,
			`subject-${rowId}`,
			userId,
			encryptedAccess,
			encryptedRefresh,
			now + 3_600_000,
			scope,
			now,
			now
		)
		.run();
};

const insertSimfile = async (
	title: string,
	userId: string,
	sourceFolderId: string | null
): Promise<number> => {
	const row = await db
		.prepare(
			`INSERT INTO simfiles (title, artist, bpm, user_id, is_published, google_drive_source_folder_id)
			 VALUES (?, 'Artist', 120, ?, 0, ?) RETURNING id`
		)
		.bind(title, userId, sourceFolderId)
		.first<{ id: number }>();
	return row!.id;
};

const seedAll = async (): Promise<void> => {
	driveFetchHook = null;
	await db.batch([
		db.prepare('DELETE FROM drive_backup_settings'),
		db.prepare('DELETE FROM simfiles'),
		db.prepare('DELETE FROM account'),
		db.prepare('DELETE FROM "user"')
	]);
	seedDrive();
	await insertUser(OWNER_ID, 'owner@example.com');
	await insertUser(OTHER_ID, 'other@example.com');
	await insertUser(NOSCOPE_ID, 'noscope@example.com');
	await insertUser(PLAIN_ID, 'plain@example.com');
	await insertGoogleAccount(OWNER_ROW, OWNER_ID, `openid ${DRIVE_READONLY_SCOPE}`);
	await insertGoogleAccount(OTHER_ROW, OTHER_ID, `openid ${DRIVE_READONLY_SCOPE}`);
	await insertGoogleAccount(NOSCOPE_ROW, NOSCOPE_ID, 'openid');
	linkedSongId = await insertSimfile('Linked Song', OWNER_ID, 'song-1');
	unlinkedSongId = await insertSimfile('Unlinked Song', OWNER_ID, null);
	movedSongId = await insertSimfile('Moved Song', OWNER_ID, 'outside-1');
	trashedSongId = await insertSimfile('Trashed Song', OWNER_ID, 'trashed-1');
	otherSongId = await insertSimfile('Other Song', OTHER_ID, 'song-1');
	dupSongId = await insertSimfile('Dup Song', OWNER_ID, 'dup-nfc');
};

const ctxFor = (userId: string | null): Ctx =>
	makeCtx({ user: userId ? { id: userId } : null, db, env });

const STATUS_FIELDS =
	'status hasGoogleAccount hasDriveReadonlyScope hasRefreshToken hasUsableAccessToken googleAccountRowId backupRootFolderId backupRootFolderName';

const setRoot = async (ctx: Ctx, folderIdOrUrl: string, accountId: string = OWNER_ROW) =>
	runQuery(ctx, {
		query: `mutation { setDriveBackupRoot(accountId: "${accountId}", folderIdOrUrl: ${JSON.stringify(folderIdOrUrl)}) { ${STATUS_FIELDS} } }`
	});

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

	env = { ...makeEnv(), DB: db, BETTER_AUTH_SECRET: SECRET };
	const tokenCtx = {
		options: { account: { encryptOAuthTokens: true } },
		secretConfig: SECRET
	} as never;
	encryptedAccess = (await setTokenUtil(DUMMY_ACCESS, tokenCtx)) ?? '';
	encryptedRefresh = (await setTokenUtil(DUMMY_REFRESH, tokenCtx)) ?? '';
	// Stored credentials must be ciphertext, not the dummy plaintext.
	expect(encryptedAccess.length).toBeGreaterThan(0);
	expect(encryptedAccess).not.toBe(DUMMY_ACCESS);
	expect(encryptedRefresh).not.toBe(DUMMY_REFRESH);
});

beforeEach(async () => {
	vi.stubGlobal('fetch', driveFetch);
	await seedAll();
});

afterAll(async () => {
	vi.unstubAllGlobals();
	await mf.dispose();
});

describe('driveBackupStatus', () => {
	it('reports SETUP_REQUIRED with no Google account and FORBIDDEN anonymous', async () => {
		const plain = await runQuery(ctxFor(PLAIN_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(plain.data?.driveBackupStatus).toMatchObject({
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			googleAccountRowId: null
		});
		const anon = await runQuery(ctxFor(null), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(anon.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('reports ROOT_REQUIRED for a live-validated grant before any root is chosen', async () => {
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.driveBackupStatus).toEqual({
			status: 'ROOT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: null,
			backupRootFolderName: null
		});
		// No settings row is created by status alone.
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toBeNull();
	});

	it('reports RECONNECT_REQUIRED when the stored scope lacks drive.readonly', async () => {
		const result = await runQuery(ctxFor(NOSCOPE_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(result.data?.driveBackupStatus).toMatchObject({
			status: 'RECONNECT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: false,
			hasRefreshToken: true,
			hasUsableAccessToken: false
		});
	});

	it('deleted configured account: reconnection surfaces the replacement row and can save a new root', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		// The configured Google row is deleted; the user reconnects and
		// gets a brand-new row id.
		await db.prepare('DELETE FROM account WHERE id = ?').bind(OWNER_ROW).run();
		await insertGoogleAccount('google-row-owner-2', OWNER_ID, `openid ${DRIVE_READONLY_SCOPE}`);

		const status = await runQuery(ctxFor(OWNER_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(status.errors).toBeUndefined();
		expect(status.data?.driveBackupStatus).toMatchObject({
			status: 'ROOT_REQUIRED',
			googleAccountRowId: 'google-row-owner-2',
			backupRootFolderId: null,
			hasUsableAccessToken: true
		});

		// An explicit deleted account id still gets no silent fallback.
		const explicit = await runQuery(ctxFor(OWNER_ID), {
			query: `{ driveBackupStatus(accountId: "${OWNER_ROW}") { ${STATUS_FIELDS} } }`
		});
		expect(explicit.data?.driveBackupStatus).toMatchObject({
			status: 'SETUP_REQUIRED',
			googleAccountRowId: null
		});

		// The replacement account can save a root, updating the settings row.
		const saved = await setRoot(ctxFor(OWNER_ID), 'root-1', 'google-row-owner-2');
		expect(saved.data?.setDriveBackupRoot).toMatchObject({
			status: 'READY',
			googleAccountRowId: 'google-row-owner-2'
		});
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toMatchObject({
			googleAccountRowId: 'google-row-owner-2',
			backupRootFolderId: 'root-1'
		});
	});

	it('multi-row owner: default picks the earliest row, explicit selection reaches the granted row and saves a root', async () => {
		const MULTI_ID = 'multi-1';
		await insertUser(MULTI_ID, 'multi@example.com');
		// Earliest row has no Drive scope; the later replacement row does.
		await insertGoogleAccount('google-row-a-noscope', MULTI_ID, 'openid');
		await insertGoogleAccount('google-row-b-good', MULTI_ID, `openid ${DRIVE_READONLY_SCOPE}`);

		const fallback = await runQuery(ctxFor(MULTI_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(fallback.data?.driveBackupStatus).toMatchObject({
			status: 'RECONNECT_REQUIRED',
			googleAccountRowId: 'google-row-a-noscope',
			hasDriveReadonlyScope: false
		});

		const explicit = await runQuery(ctxFor(MULTI_ID), {
			query: `{ driveBackupStatus(accountId: "google-row-b-good") { ${STATUS_FIELDS} } }`
		});
		expect(explicit.data?.driveBackupStatus).toMatchObject({
			status: 'ROOT_REQUIRED',
			googleAccountRowId: 'google-row-b-good',
			hasUsableAccessToken: true
		});

		const saved = await setRoot(ctxFor(MULTI_ID), 'root-1', 'google-row-b-good');
		expect(saved.data?.setDriveBackupRoot).toMatchObject({
			status: 'READY',
			googleAccountRowId: 'google-row-b-good'
		});
		await expect(getDriveBackupSettings(db, MULTI_ID)).resolves.toMatchObject({
			googleAccountRowId: 'google-row-b-good',
			backupRootFolderId: 'root-1'
		});
	});

	it('a wrong-owner explicit accountId resolves to SETUP_REQUIRED without fallback', async () => {
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ driveBackupStatus(accountId: "${OTHER_ROW}") { ${STATUS_FIELDS} } }`
		});
		expect(result.data?.driveBackupStatus).toMatchObject({
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			googleAccountRowId: null
		});
	});
});

describe('setDriveBackupRoot', () => {
	it('validates a Drive folder URL live and atomically saves settings', async () => {
		const result = await setRoot(
			ctxFor(OWNER_ID),
			'https://drive.google.com/drive/folders/root-1?usp=sharing'
		);
		expect(result.errors).toBeUndefined();
		expect(result.data?.setDriveBackupRoot).toMatchObject({
			status: 'READY',
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root',
			hasUsableAccessToken: true
		});
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toEqual({
			userId: OWNER_ID,
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: 'root-1'
		});

		const status = await runQuery(ctxFor(OWNER_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(status.data?.driveBackupStatus).toMatchObject({
			status: 'READY',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		});
	});

	it('accepts a bare folder ID and upserts on a second call', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const again = await setRoot(ctxFor(OWNER_ID), 'root-2');
		expect(again.data?.setDriveBackupRoot).toMatchObject({
			status: 'READY',
			backupRootFolderId: 'root-2'
		});
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toMatchObject({
			backupRootFolderId: 'root-2'
		});
	});

	it.each([
		['a non-folder file', 'file-1'],
		['a trashed folder', 'trashed-1'],
		['an unknown folder', 'no-such-folder'],
		['a non-Google URL', 'https://evil.example/drive/folders/root-1'],
		['a malformed value', 'not a folder!!']
	])('rejects %s with BAD_USER_INPUT and writes no settings', async (_label, value) => {
		const result = await setRoot(ctxFor(OWNER_ID), value);
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toBeNull();
	});

	it('wrong-owner accountId yields SETUP_REQUIRED and writes nothing', async () => {
		const result = await setRoot(ctxFor(OWNER_ID), 'root-1', OTHER_ROW);
		expect(result.data?.setDriveBackupRoot).toMatchObject({
			status: 'SETUP_REQUIRED',
			googleAccountRowId: null
		});
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toBeNull();
	});

	it('reports ROOT_INVALID when the configured root is later trashed', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		driveEntries.get('root-1')!.trashed = true;
		const status = await runQuery(ctxFor(OWNER_ID), {
			query: `{ driveBackupStatus { ${STATUS_FIELDS} } }`
		});
		expect(status.data?.driveBackupStatus).toMatchObject({
			status: 'ROOT_INVALID',
			backupRootFolderId: 'root-1'
		});
	});
});

describe('discoverBackupFolders', () => {
	const DISCOVER_FIELDS =
		'path status folderId folderName linkedSimfileId candidates { folderId folderName linkedSimfileId }';

	it('returns unique/missing/invalid results with batched linked ids and never writes', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const before = await getDriveBackupSettings(db, OWNER_ID);
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One", "Artist One/Not There", "../escape", "Artist One/A File", "Café"]) { ${DISCOVER_FIELDS} } }`
		});
		expect(result.errors).toBeUndefined();
		const rows = result.data?.discoverBackupFolders as Record<string, unknown>[];
		expect(rows[0]).toEqual({
			path: 'Artist One/Song One',
			status: 'UNIQUE',
			folderId: 'song-1',
			folderName: 'Song One',
			linkedSimfileId: String(linkedSongId),
			candidates: []
		});
		expect(rows[1]).toMatchObject({ path: 'Artist One/Not There', status: 'MISSING' });
		expect(rows[2]).toMatchObject({ path: '../escape', status: 'INVALID' });
		expect(rows[3]).toMatchObject({ path: 'Artist One/A File', status: 'MISSING' });
		expect(rows[4]).toMatchObject({ path: 'Café', status: 'AMBIGUOUS' });
		const candidates = rows[4].candidates as Record<string, unknown>[];
		expect(candidates).toHaveLength(2);
		expect(candidates).toContainEqual({
			folderId: 'dup-nfc',
			folderName: 'Café'.normalize('NFC'),
			linkedSimfileId: String(dupSongId)
		});
		// Discovery never writes: settings and sources are untouched.
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toEqual(before);
		const linked = await getSimfile(db, linkedSongId);
		expect(linked).not.toHaveProperty('googleDriveSourceFolderId');
	});

	it('rejects discovery with ROOT_INVALID when the saved root was trashed after saving', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		driveEntries.get('root-1')!.trashed = true;
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One"]) { ${DISCOVER_FIELDS} } }`
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('ROOT_INVALID');
		expect(result.data?.discoverBackupFolders ?? null).toBeNull();
	});

	it('mid-flight root change surfaces CONFLICT, not a stale ROOT_INVALID, when validation returns invalid', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		// The saved root is trashed, so validating it returns invalid...
		driveEntries.get('root-1')!.trashed = true;
		// ...but a new root is saved while that validation is in flight.
		let changed = false;
		driveFetchHook = async (url) => {
			if (!changed && url.includes('/files/root-1')) {
				changed = true;
				await upsertDriveBackupSettings(db, {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-2'
				});
			}
		};
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One"]) { ${DISCOVER_FIELDS} } }`
		});
		expect(changed).toBe(true);
		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
	});

	it('fails with SETUP_REQUIRED before a root is configured', async () => {
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One"]) { ${DISCOVER_FIELDS} } }`
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');
	});
});

describe('simfileDriveBackup', () => {
	const FIELDS = 'simfileId folderId folderName status';

	it('returns null for an unlinked owned simfile', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${unlinkedSongId}") { ${FIELDS} } }`
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.simfileDriveBackup).toBeNull();
	});

	it('reports LINKED for a source folder readable under the current root', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${FIELDS} } }`
		});
		expect(result.data?.simfileDriveBackup).toEqual({
			simfileId: String(linkedSongId),
			folderId: 'song-1',
			folderName: 'Song One',
			status: 'LINKED'
		});
	});

	it('reports STALE for moved-outside-root and trashed sources, keeping the persisted id', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const moved = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${movedSongId}") { ${FIELDS} } }`
		});
		expect(moved.data?.simfileDriveBackup).toEqual({
			simfileId: String(movedSongId),
			folderId: 'outside-1',
			folderName: 'Outside Song',
			status: 'STALE'
		});
		const trashed = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${trashedSongId}") { ${FIELDS} } }`
		});
		expect(trashed.data?.simfileDriveBackup).toMatchObject({
			folderId: 'trashed-1',
			folderName: 'Old Song',
			status: 'STALE'
		});
	});

	it('a root change preserves the source id but invalidates LINKED readiness', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await setRoot(ctxFor(OWNER_ID), 'root-2');
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${FIELDS} } }`
		});
		expect(result.data?.simfileDriveBackup).toMatchObject({
			folderId: 'song-1',
			status: 'STALE'
		});
	});

	it('reports CONFLICT instead of LINKED when settings change during the Drive walk', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		let changed = false;
		driveFetchHook = async (url) => {
			if (!changed && url.includes('/files/song-1')) {
				changed = true;
				await upsertDriveBackupSettings(db, {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-2'
				});
			}
		};
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${FIELDS} } }`
		});
		expect(changed).toBe(true);
		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
	});

	it('does not leak the folder to a non-owner and distinguishes missing simfiles', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const other = await runQuery(ctxFor(OTHER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${FIELDS} } }`
		});
		expect(other.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(JSON.stringify(other.data ?? {})).not.toContain('song-1');
		// Reverse direction: the other user's linked simfile is likewise
		// invisible to the owner.
		const reverse = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${otherSongId}") { ${FIELDS} } }`
		});
		expect(reverse.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		const missing = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "999999") { ${FIELDS} } }`
		});
		expect(missing.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
	});
});

describe('source id projection exclusions', () => {
	it('the general Simfile type has no googleDriveSourceFolderId field', async () => {
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfile(id: "${linkedSongId}") { id googleDriveSourceFolderId } }`
		});
		expect(result.errors?.length).toBeGreaterThan(0);
		expect(result.errors?.[0]?.message).toContain('googleDriveSourceFolderId');
	});

	it('published and mine catalog queries never serialize the source id', async () => {
		for (const query of [
			'{ simfiles(scope: PUBLISHED) { data { id title } count } }',
			'{ simfiles(scope: MINE) { data { id title } count } }'
		]) {
			const result = await runQuery(ctxFor(OWNER_ID), { query });
			expect(result.errors).toBeUndefined();
			expect(JSON.stringify(result.data)).not.toContain('googleDriveSourceFolderId');
			expect(JSON.stringify(result.data)).not.toContain('song-1');
		}
	});

	it('getSimfile strips the source from the general projection object', async () => {
		const row = await getSimfile(db, linkedSongId);
		expect(row).not.toBeNull();
		expect(row).not.toHaveProperty('googleDriveSourceFolderId');
	});
});
