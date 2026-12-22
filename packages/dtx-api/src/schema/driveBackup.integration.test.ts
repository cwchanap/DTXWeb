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
import {
	createSimfile,
	getDriveBackupSettings,
	getSimfile,
	setSimfileDriveSource,
	upsertDriveBackupSettings
} from '../db/queries';

// Fix round 1 rollback test hook: when armed, the next real chart insert
// pauses (so a concurrent link can observe the half-created draft row) and
// then fails, exercising createSimfileWithDtx's rollback on real D1.
const chartInsertHook = vi.hoisted(() => ({
	hook: null as null | (() => Promise<void>)
}));
// R3 test hook: runs immediately before the real guarded write executes,
// simulating a reset/reconnect that lands after live validation but before
// the atomic statement (the window the embedded credential predicate closes).
const writeGuardHook = vi.hoisted(() => ({
	before: null as null | ((kind: 'settings' | 'link' | 'draft') => Promise<void>),
	async run(kind: 'settings' | 'link' | 'draft'): Promise<void> {
		if (!this.before) return;
		const hook = this.before;
		this.before = null;
		await hook(kind);
	}
}));
const ownerLookupHook = vi.hoisted(() => ({ failNext: false }));
vi.mock('../db/queries', async () => {
	const actual = await vi.importActual<typeof import('../db/queries')>('../db/queries');
	return {
		...actual,
		upsertDriveBackupSettings: async (
			...args: Parameters<typeof actual.upsertDriveBackupSettings>
		) => {
			await writeGuardHook.run('settings');
			return actual.upsertDriveBackupSettings(...args);
		},
		getSimfileOwner: async (...args: Parameters<typeof actual.getSimfileOwner>) => {
			if (ownerLookupHook.failNext) {
				ownerLookupHook.failNext = false;
				throw new Error('forced ownership lookup failure');
			}
			return actual.getSimfileOwner(...args);
		},
		setSimfileDriveSource: async (...args: Parameters<typeof actual.setSimfileDriveSource>) => {
			await writeGuardHook.run('link');
			return actual.setSimfileDriveSource(...args);
		},
		createSimfile: async (...args: Parameters<typeof actual.createSimfile>) => {
			await writeGuardHook.run('draft');
			return actual.createSimfile(...args);
		},
		createDtxFiles: async (
			db: Parameters<typeof actual.createDtxFiles>[0],
			files: Parameters<typeof actual.createDtxFiles>[1]
		) => {
			if (chartInsertHook.hook) {
				const hook = chartInsertHook.hook;
				chartInsertHook.hook = null;
				await hook();
				throw new Error('forced chart insert failure');
			}
			return actual.createDtxFiles(db, files);
		}
	};
});
import {
	DRIVE_FILE_SCOPE,
	DRIVE_READONLY_SCOPE,
	selectOwnedGoogleAccount
} from '../auth/driveToken';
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
	isAppAuthorized?: boolean;
	capabilities?: { canAddChildren: boolean };
};

let mf: Miniflare;
let db: D1Database;
let env: Env;
let encryptedAccess = '';
let encryptedRefresh = '';
let driveEntries = new Map<string, DriveEntry>();
/** Folder ids readable by anyone with the link. */
let publicIds = new Set<string>();
let driveFetchHook: ((url: string) => Promise<void>) | null = null;
/** Scope list the token endpoint returns on refresh; null omits the field. */
let refreshGrantedScope: string | null = null;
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
		return Response.json({
			access_token: 'refreshed-dummy-access',
			expires_in: 3600,
			...(refreshGrantedScope ? { scope: refreshGrantedScope } : {})
		});
	}
	if (driveFetchHook) await driveFetchHook(url);
	const parsed = new URL(url);
	const parts = parsed.pathname.split('/').filter(Boolean);
	// /drive/v3/files[/<id>]
	if (parts[0] !== 'drive' || parts[2] !== 'files') {
		return new Response('{}', { status: 404 });
	}
	if (parts[4] === 'permissions') {
		const shared = publicIds.has(decodeURIComponent(parts[3]));
		return Response.json({
			permissions: [
				{ type: 'user', role: 'owner' },
				...(shared ? [{ type: 'anyone', role: 'reader' }] : [])
			]
		});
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
	const parentMatch = /'((?:\\.|[^'\\])*)' in parents/.exec(query);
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
			'outside-2',
			{ id: 'outside-2', name: 'Free Outside', mimeType: FOLDER, trashed: false, parents: [] }
		],
		[
			'trashed-2',
			{
				id: 'trashed-2',
				name: 'Free Trashed',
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
	refreshGrantedScope = null;
	publicIds = new Set();
	chartInsertHook.hook = null;
	ownerLookupHook.failNext = false;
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
			backupRootFolderId: 'root-1',
			publishFolderId: null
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

	it('refuses the dependent root write when credentials reset between token mint and write', async () => {
		// Expire the access token so resolution mints + persists a fresh one
		// (bound to that conditional-update snapshot) before the Drive read.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, OWNER_ROW)
			.run();
		let reset = false;
		driveFetchHook = async (url) => {
			if (!reset && url.includes('/files/root-1')) {
				reset = true;
				await db
					.prepare(
						`UPDATE account SET access_token = NULL, refresh_token = NULL,
						    scope = NULL, access_token_expires_at = NULL WHERE id = ?`
					)
					.bind(OWNER_ROW)
					.run();
			}
		};

		const result = await setRoot(ctxFor(OWNER_ID), 'root-1');

		expect(reset).toBe(true);
		// The superseded grant is rejected before the dependent write...
		expect(result.data?.setDriveBackupRoot).toMatchObject({ status: 'UNAVAILABLE' });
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
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One", "Artist One/Not There", "../escape", "Artist One/A File", "Café"]) { googleAccountRowId backupRootFolderId results { ${DISCOVER_FIELDS} } } }`
		});
		expect(result.errors).toBeUndefined();
		const page = result.data?.discoverBackupFolders as {
			googleAccountRowId: string;
			backupRootFolderId: string;
			results: Record<string, unknown>[];
		};
		// The server returns the exact account+root snapshot the chunk was
		// computed against (native rejects mixed snapshots).
		expect(page.googleAccountRowId).toBe(OWNER_ROW);
		expect(page.backupRootFolderId).toBe('root-1');
		const rows = page.results;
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

	it('rejects batches over the per-invocation path bound', async () => {
		const paths = Array.from({ length: 101 }, (_, index) => `Song ${index}`);
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ${JSON.stringify(paths)}) { googleAccountRowId backupRootFolderId results { ${DISCOVER_FIELDS} } } }`
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(result.data?.discoverBackupFolders ?? null).toBeNull();
	});

	it('rejects discovery with ROOT_INVALID when the saved root was trashed after saving', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		driveEntries.get('root-1')!.trashed = true;
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One"]) { googleAccountRowId backupRootFolderId results { ${DISCOVER_FIELDS} } } }`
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
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One"]) { googleAccountRowId backupRootFolderId results { ${DISCOVER_FIELDS} } } }`
		});
		expect(changed).toBe(true);
		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
	});

	it('fails with SETUP_REQUIRED before a root is configured', async () => {
		const result = await runQuery(ctxFor(OWNER_ID), {
			query: `{ discoverBackupFolders(paths: ["Artist One/Song One"]) { googleAccountRowId backupRootFolderId results { ${DISCOVER_FIELDS} } } }`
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

// ---------------------------------------------------------------------------
// Task 2: linkBackupFolder / unlinkBackupFolder / createLinkedDraft
// ---------------------------------------------------------------------------

const BACKUP_FIELDS = 'simfileId folderId folderName status';

const linkFolder = (ctx: Ctx, simfileId: number, folderId: string, replace: boolean) =>
	runQuery(ctx, {
		query: `mutation($simfileId: ID!, $folderId: String!, $replace: Boolean!) {
			linkBackupFolder(simfileId: $simfileId, folderId: $folderId, replace: $replace) { ${BACKUP_FIELDS} }
		}`,
		variables: { simfileId: String(simfileId), folderId, replace }
	});

const unlinkFolder = (ctx: Ctx, simfileId: number) =>
	runQuery(ctx, {
		query: `mutation($simfileId: ID!) {
			unlinkBackupFolder(simfileId: $simfileId) { ${BACKUP_FIELDS} }
		}`,
		variables: { simfileId: String(simfileId) }
	});

const createDraft = (ctx: Ctx, variables: Record<string, unknown>) =>
	runQuery(ctx, {
		query: `mutation($title: String, $artist: String, $bpm: Float!, $folderId: String!, $displayId: Int, $dtxFiles: [DtxFileInput!]) {
			createLinkedDraft(title: $title, artist: $artist, bpm: $bpm, folderId: $folderId, displayId: $displayId, dtxFiles: $dtxFiles) {
				id title artist bpm isPublished downloadUrl previewUrl videoPreviewUrl googleDriveFileId displayId
				dtxFiles { id label level }
			}
		}`,
		variables
	});

type SimfileDbRow = Record<string, unknown>;

const simfileDbRow = async (id: number): Promise<SimfileDbRow> => {
	const row = await db
		.prepare('SELECT * FROM simfiles WHERE id = ?')
		.bind(id)
		.first<SimfileDbRow>();
	if (!row) throw new Error(`simfile ${id} missing`);
	return row;
};

const simfileCount = async (): Promise<number> =>
	(await db.prepare('SELECT COUNT(*) AS c FROM simfiles').first<{ c: number }>())!.c;

/** Seeds archive/chart/score/inventory state that link/unlink must never touch. */
const seedImmutableState = async (simfileId: number): Promise<void> => {
	await db
		.prepare(
			"UPDATE simfiles SET download_url = 'https://drive.google.com/uc?id=archive-1', google_drive_file_id = 'archive-1' WHERE id = ?"
		)
		.bind(simfileId)
		.run();
	const chart = await db
		.prepare(
			"INSERT INTO dtx_files (label, level, simfile_id, r2_key) VALUES ('BSC', 5.5, ?, ?) RETURNING id"
		)
		.bind(simfileId, `${simfileId}/basic.dtx`)
		.first<{ id: number }>();
	await db
		.prepare(
			"INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, 1234, '2026-01-01T00:00:00Z')"
		)
		.bind(`${simfileId}/basic.dtx`, simfileId)
		.run();
	const aggregate = await db
		.prepare(
			'INSERT INTO chart_scores (chart_id, user_id, play_count, clear_count) VALUES (?, ?, 3, 1) RETURNING id'
		)
		.bind(chart!.id, OWNER_ID)
		.first<{ id: number }>();
	await db
		.prepare('INSERT INTO scores (chart_score_id, is_best, score) VALUES (?, 1, 999999)')
		.bind(aggregate!.id)
		.run();
};

const immutableSnapshot = async (simfileId: number): Promise<unknown> => {
	const row = await simfileDbRow(simfileId);
	const charts = await db
		.prepare(
			'SELECT id, label, level, simfile_id, r2_key FROM dtx_files WHERE simfile_id = ? ORDER BY id'
		)
		.bind(simfileId)
		.all();
	const objects = await db
		.prepare(
			'SELECT key, simfile_id, size, uploaded FROM simfile_objects WHERE simfile_id = ? ORDER BY key'
		)
		.bind(simfileId)
		.all();
	const scores = await db
		.prepare(
			'SELECT s.score, s.is_best FROM scores s JOIN chart_scores cs ON cs.id = s.chart_score_id JOIN dtx_files d ON d.id = cs.chart_id WHERE d.simfile_id = ? ORDER BY s.id'
		)
		.bind(simfileId)
		.all();
	const { google_drive_source_folder_id: _source, updated_at: _updated, ...rest } = row;
	return { rest, charts: charts.results, objects: objects.results, scores: scores.results };
};

describe('linkBackupFolder', () => {
	it('refuses the dependent link write when credentials reset between token mint and write', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		// Expire the access token so resolution mints + persists a fresh
		// one (bound to that conditional-update snapshot) before the
		// ancestry walk; the reset then supersedes that grant mid-walk.
		await db
			.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
			.bind(Date.now() - 60_000, OWNER_ROW)
			.run();
		let reset = false;
		driveFetchHook = async (url) => {
			if (!reset && url.includes('/files/song-2')) {
				reset = true;
				await db
					.prepare(
						`UPDATE account SET access_token = NULL, refresh_token = NULL,
						    scope = NULL, access_token_expires_at = NULL WHERE id = ?`
					)
					.bind(OWNER_ROW)
					.run();
			}
		};

		const result = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);

		expect(reset).toBe(true);
		expect(result.errors?.[0]?.extensions?.code).toBe('UNAVAILABLE');
		// Nothing persisted against the superseded grant.
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();
	});

	it('links an unlinked owned simfile and is idempotent for the same folder', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const linked = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect(linked.errors).toBeUndefined();
		expect(linked.data?.linkBackupFolder).toEqual({
			simfileId: String(unlinkedSongId),
			folderId: 'song-2',
			folderName: 'Song Two',
			status: 'LINKED'
		});
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBe('song-2');

		const again = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect(again.errors).toBeUndefined();
		expect(again.data?.linkBackupFolder).toMatchObject({
			folderId: 'song-2',
			status: 'LINKED'
		});
	});

	it('same-folder confirmation conflicts when the source changes during validation', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBe('song-2');

		// During the idempotent re-confirmation's validation walk, another
		// client unlinks the simfile.
		let unlinked = false;
		driveFetchHook = async (url) => {
			if (!unlinked && url.includes('/files/song-2')) {
				unlinked = true;
				await db
					.prepare(
						'UPDATE simfiles SET google_drive_source_folder_id = NULL WHERE id = ?'
					)
					.bind(unlinkedSongId)
					.run();
			}
		};

		const result = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);

		expect(unlinked).toBe(true);
		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();
	});

	it('requires explicit replace to relink to a different folder, never overwriting silently', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);

		const refused = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'dup-nfd', false);
		expect(refused.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(refused.errors?.[0]?.extensions?.existingSimfileId).toBeUndefined();
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBe('song-2');

		const replaced = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'dup-nfd', true);
		expect(replaced.errors).toBeUndefined();
		expect(replaced.data?.linkBackupFolder).toMatchObject({
			folderId: 'dup-nfd',
			status: 'LINKED'
		});
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBe('dup-nfd');
	});

	it('returns structured CONFLICT naming the owned holder when the folder is already linked', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const conflict = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-1', true);
		expect(conflict.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(conflict.errors?.[0]?.extensions?.existingSimfileId).toBe(String(linkedSongId));
		// replace=true never steals another record's folder.
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
	});

	it.each([
		['outside the current root', 'outside-2'],
		['trashed', 'trashed-2'],
		['not a folder', 'file-1'],
		['unknown', 'no-such-folder']
	])('rejects a folder %s with BAD_USER_INPUT and writes nothing', async (_label, folderId) => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const result = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, folderId, true);
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();
	});

	it('fails SETUP_REQUIRED before a root is configured and FORBIDDEN/NOT_FOUND for non-owners/missing', async () => {
		const noRoot = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect(noRoot.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');

		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const other = await linkFolder(ctxFor(OTHER_ID), unlinkedSongId, 'song-2', false);
		expect(other.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect(JSON.stringify(other.data ?? {})).not.toContain('song-2');
		const missing = await linkFolder(ctxFor(OWNER_ID), 999999, 'song-2', false);
		expect(missing.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
		const anon = await linkFolder(ctxFor(null), unlinkedSongId, 'song-2', false);
		expect(anon.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});

	it('a root change invalidates readiness: folders under the old root are rejected', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await setRoot(ctxFor(OWNER_ID), 'root-2');
		const result = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();
	});

	it('linking never touches archive, charts, scores or R2 inventory', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await seedImmutableState(unlinkedSongId);
		const before = await immutableSnapshot(unlinkedSongId);
		const result = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect(result.errors).toBeUndefined();
		await expect(immutableSnapshot(unlinkedSongId)).resolves.toEqual(before);
	});
});

describe('unlinkBackupFolder', () => {
	it('clears the source only, idempotently, leaving every other field intact', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await seedImmutableState(linkedSongId);
		const before = await immutableSnapshot(linkedSongId);

		const result = await unlinkFolder(ctxFor(OWNER_ID), linkedSongId);
		expect(result.errors).toBeUndefined();
		expect(result.data?.unlinkBackupFolder).toBeNull();
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBeNull();
		await expect(immutableSnapshot(linkedSongId)).resolves.toEqual(before);

		const again = await unlinkFolder(ctxFor(OWNER_ID), linkedSongId);
		expect(again.errors).toBeUndefined();
		expect(again.data?.unlinkBackupFolder).toBeNull();
	});

	it('unlinks stale links without any Drive validation (trashed folder, no settings)', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const trashed = await unlinkFolder(ctxFor(OWNER_ID), trashedSongId);
		expect(trashed.errors).toBeUndefined();
		expect((await simfileDbRow(trashedSongId)).google_drive_source_folder_id).toBeNull();

		await db.prepare('DELETE FROM drive_backup_settings').run();
		const noSettings = await unlinkFolder(ctxFor(OWNER_ID), linkedSongId);
		expect(noSettings.errors).toBeUndefined();
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBeNull();
	});

	it('is owner-only: FORBIDDEN leaves the source intact, missing is NOT_FOUND', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const other = await unlinkFolder(ctxFor(OTHER_ID), linkedSongId);
		expect(other.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
		const missing = await unlinkFolder(ctxFor(OWNER_ID), 999999);
		expect(missing.errors?.[0]?.extensions?.code).toBe('NOT_FOUND');
	});

	it('distinguishes an expired session from a verified ownership mismatch for reads and unlinks', async () => {
		const anonymousRead = await runQuery(ctxFor(null), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${BACKUP_FIELDS} } }`
		});
		expect(anonymousRead.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');

		const anonymousUnlink = await unlinkFolder(ctxFor(null), linkedSongId);
		expect(anonymousUnlink.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');

		const nonOwnerRead = await runQuery(ctxFor(OTHER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${BACKUP_FIELDS} } }`
		});
		expect(nonOwnerRead.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		const nonOwnerUnlink = await unlinkFolder(ctxFor(OTHER_ID), linkedSongId);
		expect(nonOwnerUnlink.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
	});

	it('lookup failures are UNAVAILABLE, not proof of an ownership mismatch', async () => {
		ownerLookupHook.failNext = true;
		const read = await runQuery(ctxFor(OWNER_ID), {
			query: `{ simfileDriveBackup(simfileId: "${linkedSongId}") { ${BACKUP_FIELDS} } }`
		});
		expect(read.errors?.[0]?.extensions?.code).toBe('UNAVAILABLE');

		ownerLookupHook.failNext = true;
		const unlink = await unlinkFolder(ctxFor(OWNER_ID), linkedSongId);
		expect(unlink.errors?.[0]?.extensions?.code).toBe('UNAVAILABLE');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
	});
});

describe('createLinkedDraft', () => {
	it('creates an unpublished, URL-free, metadata-only draft with charts and no inventory rows', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const result = await createDraft(ctxFor(OWNER_ID), {
			title: 'Draft Song',
			artist: 'Draft Artist',
			bpm: 140,
			folderId: 'song-2',
			dtxFiles: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
		});
		expect(result.errors).toBeUndefined();
		const draft = result.data?.createLinkedDraft as Record<string, unknown>;
		expect(draft).toMatchObject({
			title: 'Draft Song',
			isPublished: false,
			downloadUrl: null,
			previewUrl: null,
			videoPreviewUrl: null,
			googleDriveFileId: null
		});
		const draftId = Number(draft.id);
		const row = await simfileDbRow(draftId);
		expect(row).toMatchObject({
			user_id: OWNER_ID,
			is_published: 0,
			download_url: null,
			preview_url: null,
			video_preview_url: null,
			google_drive_file_id: null,
			google_drive_source_folder_id: 'song-2'
		});
		const charts = await db
			.prepare('SELECT label, level, r2_key FROM dtx_files WHERE simfile_id = ?')
			.bind(draftId)
			.all<{ label: string; level: number; r2_key: string }>();
		expect(charts.results).toEqual([
			{ label: 'BSC', level: 5.5, r2_key: `${draftId}/basic.dtx` }
		]);
		// Metadata-only: no R2 inventory entries are created for the draft.
		const objects = await db
			.prepare('SELECT COUNT(*) AS c FROM simfile_objects WHERE simfile_id = ?')
			.bind(draftId)
			.first<{ c: number }>();
		expect(objects!.c).toBe(0);
		// The general projection never exposes the private source.
		expect(JSON.stringify(result.data)).not.toContain('google_drive_source_folder_id');
		expect(JSON.stringify(result.data)).not.toContain('song-2');
	});

	it('accepts a valid zero-chart draft', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const result = await createDraft(ctxFor(OWNER_ID), {
			title: 'Empty Draft',
			artist: 'No Charts',
			bpm: 120,
			folderId: 'dup-nfd',
			dtxFiles: []
		});
		expect(result.errors).toBeUndefined();
		const draft = result.data?.createLinkedDraft as Record<string, unknown>;
		expect(draft.dtxFiles).toEqual([]);
		expect((await simfileDbRow(Number(draft.id))).google_drive_source_folder_id).toBe(
			'dup-nfd'
		);
	});

	it('duplicate zero-chart draft is a structured CONFLICT creating no row, then retry succeeds after unlink', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const first = await createDraft(ctxFor(OWNER_ID), {
			title: 'First Draft',
			artist: 'A',
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: []
		});
		expect(first.errors).toBeUndefined();
		const firstId = Number((first.data?.createLinkedDraft as Record<string, unknown>).id);
		const countBefore = await simfileCount();

		// Same folder again (valid zero-chart payload): always CONFLICT, never
		// a partial-row success inferred from chart count.
		const duplicate = await createDraft(ctxFor(OWNER_ID), {
			title: 'Second Draft',
			artist: 'A',
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: []
		});
		expect(duplicate.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(duplicate.errors?.[0]?.extensions?.existingSimfileId).toBe(String(firstId));
		expect(await simfileCount()).toBe(countBefore);

		// Reload/discover-and-retry contract: unlink the holder, retry wins.
		await unlinkFolder(ctxFor(OWNER_ID), firstId);
		const retried = await createDraft(ctxFor(OWNER_ID), {
			title: 'Second Draft',
			artist: 'A',
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: []
		});
		expect(retried.errors).toBeUndefined();
		expect(
			(
				await simfileDbRow(
					Number((retried.data?.createLinkedDraft as Record<string, unknown>).id)
				)
			).google_drive_source_folder_id
		).toBe('song-2');
	});

	it('CONFLICT against a pre-existing linked simfile creates no row and deletes nothing', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const before = await immutableSnapshot(linkedSongId);
		const countBefore = await simfileCount();
		const result = await createDraft(ctxFor(OWNER_ID), {
			title: 'Clash Draft',
			artist: 'A',
			bpm: 120,
			folderId: 'song-1',
			dtxFiles: [{ label: 'BSC', level: 1, fileName: 'basic.dtx' }]
		});
		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(result.errors?.[0]?.extensions?.existingSimfileId).toBe(String(linkedSongId));
		expect(await simfileCount()).toBe(countBefore);
		await expect(immutableSnapshot(linkedSongId)).resolves.toEqual(before);
	});

	it('rejects invalid folders, bad chart names and unconfigured roots without creating rows', async () => {
		const noRoot = await createDraft(ctxFor(OWNER_ID), {
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: []
		});
		expect(noRoot.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');

		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const countBefore = await simfileCount();
		for (const folderId of ['outside-2', 'trashed-2', 'file-1', 'no-such-folder']) {
			const result = await createDraft(ctxFor(OWNER_ID), {
				bpm: 120,
				folderId,
				dtxFiles: []
			});
			expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		}
		const badChart = await createDraft(ctxFor(OWNER_ID), {
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: [{ label: 'BSC', level: 1, fileName: 'not-a-dtx.txt' }]
		});
		expect(badChart.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(await simfileCount()).toBe(countBefore);
	});

	it('drafts stay private: unpublished rows are owner-only and the generic update cannot set the source', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const created = await createDraft(ctxFor(OWNER_ID), {
			title: 'Private Draft',
			artist: 'A',
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: []
		});
		const draftId = Number((created.data?.createLinkedDraft as Record<string, unknown>).id);

		const asOther = await runQuery(ctxFor(OTHER_ID), {
			query: `{ simfile(id: "${draftId}") { id title } }`
		});
		expect(asOther.data?.simfile).toBeNull();
		const published = await runQuery(ctxFor(OTHER_ID), {
			query: '{ simfiles(scope: PUBLISHED) { data { id } } }'
		});
		expect(JSON.stringify(published.data)).not.toContain(String(draftId));

		// SimfileUpdate has no source field: the generic update path cannot
		// smuggle a private backup link in.
		const smuggled = await runQuery(ctxFor(OWNER_ID), {
			query: `mutation { updateSimfile(id: "${draftId}", input: { title: "X", googleDriveSourceFolderId: "song-1" }) { id } }`
		});
		expect(smuggled.errors?.length).toBeGreaterThan(0);
		expect((await simfileDbRow(draftId)).google_drive_source_folder_id).toBe('song-2');
	});
});

// ---------------------------------------------------------------------------
// Fix round 1: conditional writes, settings-snapshot guard, real rollback.
// ---------------------------------------------------------------------------

describe('conditional source writes', () => {
	it('two concurrent links: the loser gets CONFLICT and never overwrites the winner', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		// Pause the first link inside its Drive validation (after it read the
		// unlinked source), let a second link to a different folder complete,
		// then release the first — its conditional update must lose.
		let releaseGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		let entered = false;
		driveFetchHook = async (url) => {
			if (!entered && url.includes('/files/song-2')) {
				entered = true;
				await gate;
			}
		};
		const first = linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		await vi.waitFor(() => expect(entered).toBe(true), { timeout: 15_000, interval: 50 });

		const second = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'dup-nfd', false);
		expect(second.errors).toBeUndefined();
		expect(second.data?.linkBackupFolder).toMatchObject({
			folderId: 'dup-nfd',
			status: 'LINKED'
		});

		releaseGate();
		const firstResult = await first;
		expect(firstResult.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBe('dup-nfd');
	});

	it('settings change between validation and write: CONFLICT and nothing written (link and draft)', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		let changed = false;
		driveFetchHook = async (url) => {
			if (!changed && url.includes('/files/song-2')) {
				changed = true;
				await upsertDriveBackupSettings(db, {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-2'
				});
			}
		};
		const link = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);
		expect(changed).toBe(true);
		expect(link.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();

		// Same race on the draft path, against the now-current root-2: the
		// folder validated under root-1 settings must not be attached.
		changed = false;
		driveFetchHook = async (url) => {
			if (!changed && url.includes('/files/song-2')) {
				changed = true;
				// Settings flip back mid-validation; the write-time guard and
				// the post-walk recheck both see a snapshot mismatch vs the
				// validation start (root-2) — CONFLICT, no row.
				await upsertDriveBackupSettings(db, {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-1'
				});
			}
		};
		const countBefore = await simfileCount();
		const draft = await createDraft(ctxFor(OWNER_ID), {
			title: 'Raced Draft',
			bpm: 120,
			folderId: 'song-2',
			dtxFiles: []
		});
		// The recheck after the walk already rejects this; either way the
		// outcome is CONFLICT with no row created.
		expect(draft.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(await simfileCount()).toBe(countBefore);
	});

	it('queries-level guards reject stale source and stale settings snapshots without writing', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		// Stale expected source: linkedSong is on song-1, not unlinked.
		await expect(
			setSimfileDriveSource(db, linkedSongId, OWNER_ID, 'song-2', {
				expectedSourceFolderId: null
			})
		).rejects.toThrow('Drive backup source changed');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');

		// Stale settings snapshot: current root is root-1, guard says root-2.
		await expect(
			setSimfileDriveSource(db, unlinkedSongId, OWNER_ID, 'song-2', {
				expectedSourceFolderId: null,
				settings: {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-2'
				}
			})
		).rejects.toThrow('Drive backup configuration changed');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();

		// Matching snapshot + expected source succeeds.
		const updated = await setSimfileDriveSource(db, unlinkedSongId, OWNER_ID, 'song-2', {
			expectedSourceFolderId: null,
			settings: {
				userId: OWNER_ID,
				googleAccountRowId: OWNER_ROW,
				backupRootFolderId: 'root-1'
			}
		});
		expect(updated.googleDriveSourceFolderId).toBe('song-2');

		// Guarded draft insert: stale snapshot creates no row; current one does.
		const countBefore = await simfileCount();
		await expect(
			createSimfile(db, {
				title: 'Guarded',
				artist: 'A',
				bpm: 120,
				userId: OWNER_ID,
				googleDriveSourceFolderId: 'dup-nfd',
				driveBackupSettingsGuard: {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-2'
				}
			})
		).rejects.toThrow('Drive backup configuration changed');
		expect(await simfileCount()).toBe(countBefore);

		const created = await createSimfile(db, {
			title: 'Guarded',
			artist: 'A',
			bpm: 120,
			userId: OWNER_ID,
			googleDriveSourceFolderId: 'dup-nfd',
			driveBackupSettingsGuard: {
				userId: OWNER_ID,
				googleAccountRowId: OWNER_ROW,
				backupRootFolderId: 'root-1'
			}
		});
		expect(created.googleDriveSourceFolderId).toBe('dup-nfd');
		expect(await simfileCount()).toBe(countBefore + 1);
	});
});

describe('draft rollback-and-retry (real failure after insert)', () => {
	it('chart-insert failure rolls back the draft row, a concurrent link conflicts against the half-row, and retry succeeds', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const countBefore = await simfileCount();

		let draftIdDuringWindow: number | null = null;
		const concurrentLinkBox: { result: Awaited<ReturnType<typeof runQuery>> | null } = {
			result: null
		};
		chartInsertHook.hook = async () => {
			// The draft simfile row (with source attached) already exists; its
			// charts do not. A competing link to the same folder must see the
			// holder and CONFLICT — never succeed against the half-row.
			const row = await db
				.prepare(
					"SELECT id FROM simfiles WHERE google_drive_source_folder_id = 'song-2' AND user_id = ?"
				)
				.bind(OWNER_ID)
				.first<{ id: number }>();
			draftIdDuringWindow = row?.id ?? null;
			concurrentLinkBox.result = await linkFolder(
				ctxFor(OWNER_ID),
				unlinkedSongId,
				'song-2',
				false
			);
		};

		const draft = await createDraft(ctxFor(OWNER_ID), {
			title: 'Rolled Back Draft',
			artist: 'A',
			bpm: 140,
			folderId: 'song-2',
			dtxFiles: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
		});
		expect(draft.errors?.length).toBeGreaterThan(0);
		expect(draftIdDuringWindow).not.toBeNull();
		expect(concurrentLinkBox.result?.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(concurrentLinkBox.result?.errors?.[0]?.extensions?.existingSimfileId).toBe(
			String(draftIdDuringWindow)
		);

		// Rolled back: no partial row, and the competing link did not steal it.
		expect(await simfileCount()).toBe(countBefore);
		const leftover = await db
			.prepare("SELECT id FROM simfiles WHERE google_drive_source_folder_id = 'song-2'")
			.first();
		expect(leftover).toBeNull();
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();

		// Retry after rollback succeeds end-to-end (chart row included).
		const retry = await createDraft(ctxFor(OWNER_ID), {
			title: 'Rolled Back Draft',
			artist: 'A',
			bpm: 140,
			folderId: 'song-2',
			dtxFiles: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
		});
		expect(retry.errors).toBeUndefined();
		const retryId = Number((retry.data?.createLinkedDraft as Record<string, unknown>).id);
		expect((await simfileDbRow(retryId)).google_drive_source_folder_id).toBe('song-2');
		const charts = await db
			.prepare('SELECT r2_key FROM dtx_files WHERE simfile_id = ?')
			.bind(retryId)
			.all<{ r2_key: string }>();
		expect(charts.results).toEqual([{ r2_key: `${retryId}/basic.dtx` }]);
	});
});

// R3: the credential predicate is folded into each dependent write, so a
// reset landing after live validation but before the statement cannot
// persist anything under the superseded grant.
describe('R3 atomic grant predicate', () => {
	const resetOwnerCredentials = async (): Promise<void> => {
		await db
			.prepare(
				`UPDATE account SET access_token = NULL, refresh_token = NULL,
				    scope = NULL, access_token_expires_at = NULL, updated_at = ?
				 WHERE id = ?`
			)
			.bind(Date.now() + 1, OWNER_ROW)
			.run();
	};

	it('root save: reset immediately before the settings write → CONFLICT, nothing persisted', async () => {
		writeGuardHook.before = async (kind) => {
			expect(kind).toBe('settings');
			await resetOwnerCredentials();
		};

		const result = await setRoot(ctxFor(OWNER_ID), 'root-1');

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toBeNull();
	});

	it('link: reset immediately before the conditional source write → CONFLICT, source unchanged', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		writeGuardHook.before = async (kind) => {
			expect(kind).toBe('link');
			await resetOwnerCredentials();
		};

		const result = await linkFolder(ctxFor(OWNER_ID), unlinkedSongId, 'song-2', false);

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();
	});

	it('draft: reset immediately before the guarded insert → CONFLICT, no row created', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		const before = await simfileCount();
		writeGuardHook.before = async (kind) => {
			expect(kind).toBe('draft');
			await resetOwnerCredentials();
		};

		const result = await createDraft(ctxFor(OWNER_ID), {
			title: 'Reset Draft',
			artist: 'Draft Artist',
			bpm: 140,
			folderId: 'song-2',
			dtxFiles: []
		});

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect(await simfileCount()).toBe(before);
	});

	it('stale snapshots fail the settings, source and insert predicates directly', async () => {
		const snapshot = await selectOwnedGoogleAccount(env, OWNER_ID, OWNER_ROW);
		expect(snapshot).not.toBeNull();
		await resetOwnerCredentials();

		await expect(
			upsertDriveBackupSettings(db, {
				userId: OWNER_ID,
				googleAccountRowId: OWNER_ROW,
				backupRootFolderId: 'root-1',
				credentialSnapshot: snapshot!
			})
		).rejects.toThrow(/grant changed/);
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toBeNull();

		// Seed settings without the credential guard so the source/insert
		// guards are the only remaining failure cause.
		await upsertDriveBackupSettings(db, {
			userId: OWNER_ID,
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: 'root-1'
		});
		await expect(
			setSimfileDriveSource(db, unlinkedSongId, OWNER_ID, 'song-2', {
				expectedSourceFolderId: null,
				settings: {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-1',
					credentialSnapshot: snapshot!
				}
			})
		).rejects.toThrow(/grant changed/);
		expect((await simfileDbRow(unlinkedSongId)).google_drive_source_folder_id).toBeNull();

		const before = await simfileCount();
		await expect(
			createSimfile(db, {
				title: 'Stale Draft',
				artist: 'Draft Artist',
				bpm: 120,
				userId: OWNER_ID,
				isPublished: false,
				displayId: null,
				downloadUrl: null,
				previewUrl: null,
				videoPreviewUrl: null,
				googleDriveSourceFolderId: 'song-2',
				driveBackupSettingsGuard: {
					userId: OWNER_ID,
					googleAccountRowId: OWNER_ROW,
					backupRootFolderId: 'root-1',
					credentialSnapshot: snapshot!
				}
			})
		).rejects.toThrow(/configuration changed/);
		expect(await simfileCount()).toBe(before);
	});

	it('maps a concurrent first settings insert (UNIQUE on cause) to settings changed', async () => {
		const snapshot = await selectOwnedGoogleAccount(env, OWNER_ID, OWNER_ROW);
		expect(snapshot).not.toBeNull();
		// A concurrent first-time save already inserted the settings row:
		// this expected-absent insert collides on the userId primary key.
		await upsertDriveBackupSettings(db, {
			userId: OWNER_ID,
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: 'root-1'
		});

		await expect(
			upsertDriveBackupSettings(db, {
				userId: OWNER_ID,
				googleAccountRowId: OWNER_ROW,
				backupRootFolderId: 'root-2',
				credentialSnapshot: snapshot!,
				expectedSettings: null
			})
		).rejects.toThrow(/Drive backup settings changed/);
		// The concurrent row stands untouched.
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toMatchObject({
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: 'root-1'
		});
	});
});

// Regression: the account page supports selecting among the owner's linked
// accounts, so an explicit save for another OWNED LIVE account must replace
// the captured settings snapshot (while a concurrent settings change still
// conflicts).
describe('account-switch root save', () => {
	it('replaces the captured settings snapshot with another owned live account', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await insertGoogleAccount('google-row-owner-b', OWNER_ID, `openid ${DRIVE_READONLY_SCOPE}`);

		const result = await setRoot(ctxFor(OWNER_ID), 'root-2', 'google-row-owner-b');

		expect(result.errors).toBeUndefined();
		expect(result.data?.setDriveBackupRoot).toMatchObject({
			status: 'READY',
			googleAccountRowId: 'google-row-owner-b',
			backupRootFolderId: 'root-2'
		});
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toMatchObject({
			googleAccountRowId: 'google-row-owner-b',
			backupRootFolderId: 'root-2'
		});
	});

	it('conflicts when settings change concurrently after request start', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		writeGuardHook.before = async (kind) => {
			expect(kind).toBe('settings');
			// Concurrent save lands after this request captured root-1.
			await upsertDriveBackupSettings(db, {
				userId: OWNER_ID,
				googleAccountRowId: OWNER_ROW,
				backupRootFolderId: 'root-2'
			});
		};

		const result = await setRoot(ctxFor(OWNER_ID), 'root-1');

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		// The concurrent write stands; the stale save persisted nothing.
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toMatchObject({
			googleAccountRowId: OWNER_ROW,
			backupRootFolderId: 'root-2'
		});
	});
});

// --- Archive publishing setup (HPA-1046) ---

const PUBLISH_ID = 'publisher-1';
const PUBLISH_ROW = 'google-row-publisher';
const BOTH_SCOPES = `openid ${DRIVE_READONLY_SCOPE} ${DRIVE_FILE_SCOPE}`;
const PUBLISH_FIELDS =
	'status hasDriveReadonlyScope hasDriveFileScope publishFolderId publishFolderName publishStatus backupRootFolderId googleAccountRowId';

/** Folder picked through Picker: app-authorized, writable and public. */
const addPickedFolder = (
	id: string,
	parents: string[] = [],
	extra: Partial<DriveEntry> = {}
): void => {
	driveEntries.set(id, {
		id,
		name: `Folder ${id}`,
		mimeType: FOLDER,
		trashed: false,
		parents,
		isAppAuthorized: true,
		capabilities: { canAddChildren: true },
		...extra
	});
	publicIds.add(id);
};

const publishStatus = async (ctx: Ctx) => {
	const result = await runQuery(ctx, {
		query: `{ driveBackupStatus { ${PUBLISH_FIELDS} } }`
	});
	expect(result.errors).toBeUndefined();
	return result.data?.driveBackupStatus as Record<string, unknown>;
};

const setPublishFolder = (ctx: Ctx, folderId: string, accountId = PUBLISH_ROW) =>
	runQuery(ctx, {
		query: `mutation { setDrivePublishFolder(accountId: "${accountId}", folderId: "${folderId}") { ${PUBLISH_FIELDS} } }`
	});

const savedPublishFolder = async (): Promise<string | null | undefined> =>
	(await getDriveBackupSettings(db, PUBLISH_ID))?.publishFolderId;

/** An owner with both scopes, a saved root (root-1) and a picked folder. */
const seedPublisher = async (scope = BOTH_SCOPES): Promise<void> => {
	await insertUser(PUBLISH_ID, 'publisher@example.com');
	await insertGoogleAccount(PUBLISH_ROW, PUBLISH_ID, scope);
	const saved = await setRoot(ctxFor(PUBLISH_ID), 'root-1', PUBLISH_ROW);
	expect(saved.errors).toBeUndefined();
	addPickedFolder('share-1');
};

/**
 * Expires the publisher's access token so the next Drive call refreshes it,
 * and makes Google's refresh grant only drive.readonly.
 */
const narrowGrantOnRefresh = async (): Promise<void> => {
	await db
		.prepare('UPDATE account SET access_token_expires_at = ? WHERE id = ?')
		.bind(Date.now() - 60_000, PUBLISH_ROW)
		.run();
	refreshGrantedScope = DRIVE_READONLY_SCOPE;
};

describe('archive publishing status', () => {
	it('asks for Drive backup setup before anything else', async () => {
		await insertUser(PUBLISH_ID, 'publisher@example.com');
		await insertGoogleAccount(PUBLISH_ROW, PUBLISH_ID, BOTH_SCOPES);
		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'ROOT_REQUIRED',
			hasDriveFileScope: true,
			publishFolderId: null,
			publishStatus: 'SETUP_REQUIRED'
		});
		await expect(publishStatus(ctxFor(PLAIN_ID))).resolves.toMatchObject({
			hasDriveFileScope: false,
			publishStatus: 'SETUP_REQUIRED'
		});
	});

	it('asks for Drive backup setup, not reconnect, for an identity-only Google account', async () => {
		await expect(publishStatus(ctxFor(NOSCOPE_ID))).resolves.toMatchObject({
			status: 'RECONNECT_REQUIRED',
			hasDriveFileScope: false,
			publishStatus: 'SETUP_REQUIRED'
		});
	});

	it('reports a missing drive.file as needed permission and keeps backup READY', async () => {
		await seedPublisher(`openid ${DRIVE_READONLY_SCOPE}`);
		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'READY',
			hasDriveFileScope: false,
			publishStatus: 'PERMISSION_REQUIRED'
		});
	});

	it('asks for a folder, then reports the saved one until it stops qualifying', async () => {
		await seedPublisher();
		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'READY',
			publishFolderId: null,
			publishFolderName: null,
			publishStatus: 'FOLDER_REQUIRED'
		});

		const saved = await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		expect(saved.errors).toBeUndefined();
		expect(saved.data?.setDrivePublishFolder).toMatchObject({
			status: 'READY',
			publishFolderId: 'share-1',
			publishFolderName: 'Folder share-1',
			publishStatus: 'READY'
		});

		publicIds.delete('share-1');
		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			publishFolderId: 'share-1',
			publishFolderName: 'Folder share-1',
			publishStatus: 'FOLDER_INVALID'
		});
	});

	it('keeps the destination and scope visible while reconnect is needed', async () => {
		await seedPublisher();
		await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		await db
			.prepare('UPDATE account SET refresh_token = NULL WHERE id = ?')
			.bind(PUBLISH_ROW)
			.run();
		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'RECONNECT_REQUIRED',
			hasDriveFileScope: true,
			publishFolderId: 'share-1',
			publishStatus: 'RECONNECT_REQUIRED'
		});
	});

	it('keeps the saved destination in a failed root save result', async () => {
		await seedPublisher();
		await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		await db
			.prepare('UPDATE account SET refresh_token = NULL WHERE id = ?')
			.bind(PUBLISH_ROW)
			.run();

		const result = await runQuery(ctxFor(PUBLISH_ID), {
			query: `mutation { setDriveBackupRoot(accountId: "${PUBLISH_ROW}", folderIdOrUrl: "root-2") { ${PUBLISH_FIELDS} } }`
		});

		expect(result.data?.setDriveBackupRoot).toMatchObject({
			status: 'RECONNECT_REQUIRED',
			hasDriveFileScope: true,
			publishFolderId: 'share-1'
		});
		await expect(savedPublishFolder()).resolves.toBe('share-1');
	});

	it('keeps backup READY but needs permission once a refresh narrows the grant', async () => {
		await seedPublisher();
		await narrowGrantOnRefresh();

		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'READY',
			hasDriveFileScope: false,
			publishStatus: 'PERMISSION_REQUIRED'
		});
		const row = await selectOwnedGoogleAccount(env, PUBLISH_ID, PUBLISH_ROW);
		expect(row?.scope).not.toContain(DRIVE_FILE_SCOPE);
	});

	it('reports the narrowed grant on the pre-root request that refreshes it', async () => {
		await seedPublisher();
		await db.prepare('DELETE FROM drive_backup_settings').run();
		await narrowGrantOnRefresh();

		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'ROOT_REQUIRED',
			hasDriveFileScope: false
		});
	});

	it('reports both scopes as lost on the status request that drops them', async () => {
		await seedPublisher();
		await narrowGrantOnRefresh();
		refreshGrantedScope = 'openid';

		await expect(publishStatus(ctxFor(PUBLISH_ID))).resolves.toMatchObject({
			status: 'RECONNECT_REQUIRED',
			hasDriveReadonlyScope: false,
			hasDriveFileScope: false
		});
	});

	it('reports both scopes as lost on the root save that drops them', async () => {
		await seedPublisher();
		await narrowGrantOnRefresh();
		refreshGrantedScope = 'openid';

		const result = await runQuery(ctxFor(PUBLISH_ID), {
			query: `mutation { setDriveBackupRoot(accountId: "${PUBLISH_ROW}", folderIdOrUrl: "root-2") { ${PUBLISH_FIELDS} } }`
		});

		expect(result.data?.setDriveBackupRoot).toMatchObject({
			status: 'RECONNECT_REQUIRED',
			hasDriveReadonlyScope: false,
			hasDriveFileScope: false
		});
	});

	it('still asks to reconnect after a failed root save when no destination is saved', async () => {
		await seedPublisher();
		await db
			.prepare('UPDATE account SET refresh_token = NULL WHERE id = ?')
			.bind(PUBLISH_ROW)
			.run();

		const result = await runQuery(ctxFor(PUBLISH_ID), {
			query: `mutation { setDriveBackupRoot(accountId: "${PUBLISH_ROW}", folderIdOrUrl: "root-2") { ${PUBLISH_FIELDS} } }`
		});

		expect(result.data?.setDriveBackupRoot).toMatchObject({
			status: 'RECONNECT_REQUIRED',
			publishStatus: 'RECONNECT_REQUIRED',
			publishFolderId: null
		});
	});
});

describe('setDrivePublishFolder', () => {
	it.each([
		['the backup root itself', 'root-1'],
		['an ancestor of the backup root', 'above-root'],
		['a descendant of the backup root', 'artist-1'],
		['a private folder', 'private-1'],
		['a trashed folder', 'binned-1'],
		['a folder the app is not authorized for', 'unpicked-1'],
		['a folder it cannot add to', 'locked-1']
	])('rejects %s and saves nothing', async (_label, folderId) => {
		await seedPublisher();
		// Make every candidate otherwise acceptable, so only the named
		// property can reject it.
		addPickedFolder('above-root');
		addPickedFolder('root-1', ['above-root']);
		addPickedFolder('artist-1', ['root-1']);
		addPickedFolder('private-1');
		publicIds.delete('private-1');
		addPickedFolder('binned-1', [], { trashed: true });
		addPickedFolder('unpicked-1', [], { isAppAuthorized: false });
		addPickedFolder('locked-1', [], { capabilities: { canAddChildren: false } });

		const result = await setPublishFolder(ctxFor(PUBLISH_ID), folderId);

		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('saves nothing when a refresh narrows the grant to read-only', async () => {
		await seedPublisher();
		await narrowGrantOnRefresh();

		const result = await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');

		expect(result.errors?.[0]?.extensions?.code).toBe('RECONNECT_REQUIRED');
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('rejects a folder id that is not a Drive id', async () => {
		await seedPublisher();
		const result = await setPublishFolder(ctxFor(PUBLISH_ID), 'not a folder');
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
	});

	it("rejects another user's account and writes nothing", async () => {
		await seedPublisher();
		const result = await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1', OWNER_ROW);
		expect(result.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');
		await expect(savedPublishFolder()).resolves.toBeNull();
		await expect(getDriveBackupSettings(db, OWNER_ID)).resolves.toBeNull();
	});

	it('requires the account that Drive backup is configured with', async () => {
		await seedPublisher();
		await insertGoogleAccount('google-row-publisher-2', PUBLISH_ID, BOTH_SCOPES);
		const result = await setPublishFolder(
			ctxFor(PUBLISH_ID),
			'share-1',
			'google-row-publisher-2'
		);
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('requires a configured backup root and the publishing scope', async () => {
		await insertUser(PUBLISH_ID, 'publisher@example.com');
		await insertGoogleAccount(PUBLISH_ROW, PUBLISH_ID, BOTH_SCOPES);
		addPickedFolder('share-1');
		const noRoot = await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		expect(noRoot.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');

		await setRoot(ctxFor(PUBLISH_ID), 'root-1', PUBLISH_ROW);
		await db
			.prepare('UPDATE account SET scope = ? WHERE id = ?')
			.bind(`openid ${DRIVE_READONLY_SCOPE}`, PUBLISH_ROW)
			.run();
		const noScope = await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		expect(noScope.errors?.[0]?.extensions?.code).toBe('RECONNECT_REQUIRED');
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('conflicts when the backup root changes while the folder is checked', async () => {
		await seedPublisher();
		driveFetchHook = async (url) => {
			if (!url.includes('/permissions')) return;
			driveFetchHook = null;
			await db
				.prepare(
					'UPDATE drive_backup_settings SET backup_root_folder_id = ? WHERE user_id = ?'
				)
				.bind('root-2', PUBLISH_ID)
				.run();
		};
		const result = await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('is closed to anonymous callers', async () => {
		const result = await setPublishFolder(ctxFor(null), 'share-1');
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});
});

describe('publish destination lifetime', () => {
	beforeEach(async () => {
		await seedPublisher();
		await setPublishFolder(ctxFor(PUBLISH_ID), 'share-1');
		await expect(savedPublishFolder()).resolves.toBe('share-1');
	});

	it('survives saving the same root again', async () => {
		const result = await setRoot(ctxFor(PUBLISH_ID), 'root-1', PUBLISH_ROW);
		expect(result.errors).toBeUndefined();
		await expect(savedPublishFolder()).resolves.toBe('share-1');
	});

	it('is cleared when the backup root changes', async () => {
		const result = await setRoot(ctxFor(PUBLISH_ID), 'root-2', PUBLISH_ROW);
		expect(result.errors).toBeUndefined();
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('is cleared when the backup account changes', async () => {
		await insertGoogleAccount('google-row-publisher-2', PUBLISH_ID, BOTH_SCOPES);
		const result = await setRoot(ctxFor(PUBLISH_ID), 'root-1', 'google-row-publisher-2');
		expect(result.errors).toBeUndefined();
		await expect(savedPublishFolder()).resolves.toBeNull();
	});

	it('follows the same rule on the upsert without a credential snapshot', async () => {
		const upsert = (backupRootFolderId: string) =>
			upsertDriveBackupSettings(db, {
				userId: PUBLISH_ID,
				googleAccountRowId: PUBLISH_ROW,
				backupRootFolderId
			});
		await expect(upsert('root-1')).resolves.toMatchObject({ publishFolderId: 'share-1' });
		await expect(upsert('root-2')).resolves.toMatchObject({ publishFolderId: null });
	});
});

describe('createLinkedDraft publish fields', () => {
	const BUCKET = 'https://chart.example.com';
	const createWithFields = (ctx: Ctx, variables: Record<string, unknown>) =>
		runQuery(ctx, {
			query: `mutation($bpm: Float!, $folderId: String!, $publishDate: String, $downloadUrl: String, $videoPreviewUrl: String) {
				createLinkedDraft(bpm: $bpm, folderId: $folderId, publishDate: $publishDate, downloadUrl: $downloadUrl, videoPreviewUrl: $videoPreviewUrl) {
					id isPublished downloadUrl videoPreviewUrl publishDate
				}
			}`,
			variables: { bpm: 140, folderId: 'song-2', ...variables }
		});
	const bucketCtx = (): Ctx => ({
		...ctxFor(OWNER_ID),
		env: { ...env, PUBLIC_SIMFILE_BUCKET_URL: BUCKET }
	});

	beforeEach(async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
	});

	it('stores the optional publish date, download link and video preview on an unpublished draft', async () => {
		const result = await createWithFields(ctxFor(OWNER_ID), {
			publishDate: '2026-01-15T00:00:00.000Z',
			downloadUrl: 'https://www.dropbox.com/s/abc/song.zip',
			videoPreviewUrl: 'https://www.youtube.com/watch?v=abc'
		});
		expect(result.errors).toBeUndefined();
		expect(result.data?.createLinkedDraft).toMatchObject({
			isPublished: false,
			downloadUrl: 'https://www.dropbox.com/s/abc/song.zip',
			videoPreviewUrl: 'https://www.youtube.com/watch?v=abc',
			publishDate: '2026-01-15T00:00:00.000Z'
		});
		const row = await simfileDbRow(
			Number((result.data?.createLinkedDraft as { id: string }).id)
		);
		expect(row).toMatchObject({
			is_published: 0,
			download_url: 'https://www.dropbox.com/s/abc/song.zip',
			video_preview_url: 'https://www.youtube.com/watch?v=abc',
			publish_date: '2026-01-15T00:00:00.000Z'
		});
	});

	it('refuses a publish date that does not parse before any Drive read, and creates nothing', async () => {
		let driveRequests = 0;
		driveFetchHook = async () => {
			driveRequests += 1;
		};
		const before = await simfileCount();
		const result = await createWithFields(ctxFor(OWNER_ID), { publishDate: 'not a date' });
		expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
		expect(result.errors?.[0]?.message).toBe('Invalid publishDate');
		expect(driveRequests).toBe(0);
		await expect(simfileCount()).resolves.toBe(before);
	});

	it.each(['javascript:alert(1)', `${BUCKET}/12/bass.ogg`])(
		'refuses the download link %s the way updateSimfile does, and creates nothing',
		async (downloadUrl) => {
			const before = await simfileCount();
			const result = await createWithFields(bucketCtx(), { downloadUrl });
			expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
			expect(result.errors?.[0]?.message).toBe('Invalid downloadUrl');
			await expect(simfileCount()).resolves.toBe(before);
		}
	);
});

describe('createDrivePickerToken', () => {
	const pickerToken = (ctx: Ctx, accountId = PUBLISH_ROW) =>
		runQuery(ctx, {
			query: `mutation { createDrivePickerToken(accountId: "${accountId}") }`
		});
	const ctxWithHeaders = (headers: Record<string, string>): Ctx => ({
		...ctxFor(PUBLISH_ID),
		request: new Request('http://test/graphql', { headers })
	});

	it('returns the access token of an owned account that holds both scopes', async () => {
		await seedPublisher();
		const result = await pickerToken(ctxWithHeaders({ cookie: 'session=1' }));
		expect(result.errors).toBeUndefined();
		expect(result.data?.createDrivePickerToken).toBe(DUMMY_ACCESS);
	});

	it.each(['Bearer desktop-session-token', 'Basic abc'])(
		'rejects a request with an Authorization header (%s)',
		async (authorization) => {
			await seedPublisher();
			const result = await pickerToken(
				ctxWithHeaders({ authorization, cookie: 'session=1' })
			);
			expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
			expect(JSON.stringify(result)).not.toContain(DUMMY_ACCESS);
		}
	);

	it('refuses the token when a refresh narrows the grant to read-only', async () => {
		await seedPublisher();
		await narrowGrantOnRefresh();

		const result = await pickerToken(ctxWithHeaders({ cookie: 'session=1' }));

		expect(result.errors?.[0]?.extensions?.code).toBe('RECONNECT_REQUIRED');
		expect(result.data?.createDrivePickerToken ?? null).toBeNull();
		expect(JSON.stringify(result)).not.toContain('refreshed-dummy-access');
	});

	it("rejects another user's account", async () => {
		await seedPublisher();
		const result = await pickerToken(ctxFor(PUBLISH_ID), OWNER_ROW);
		expect(result.errors?.[0]?.extensions?.code).toBe('SETUP_REQUIRED');
		expect(JSON.stringify(result)).not.toContain(DUMMY_ACCESS);
	});

	it('requires both scopes on the account', async () => {
		await seedPublisher(`openid ${DRIVE_READONLY_SCOPE}`);
		const result = await pickerToken(ctxFor(PUBLISH_ID));
		expect(result.errors?.[0]?.extensions?.code).toBe('RECONNECT_REQUIRED');
		expect(JSON.stringify(result)).not.toContain(DUMMY_ACCESS);
	});

	it('is closed to anonymous callers', async () => {
		const result = await pickerToken(ctxFor(null));
		expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
	});
});

describe('relink and unlink while a Drive publication is running', () => {
	const holdPublication = async (simfileId: number): Promise<void> => {
		await db
			.prepare(
				`INSERT INTO drive_publications (simfile_id, job_id, user_id, status, google_account_row_id,
				   backup_root_folder_id, source_folder_id, destination_folder_id, make_visible, updated_at)
				 VALUES (?, 'job-held', ?, 'UPLOADING', ?, 'root-1', 'song-1', 'share-1', 0, '2026-06-01T00:00:00.000Z')`
			)
			.bind(simfileId, OWNER_ID, OWNER_ROW)
			.run();
	};

	it('refuses unlink with CONFLICT and leaves the source linked', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await holdPublication(linkedSongId);

		const result = await unlinkFolder(ctxFor(OWNER_ID), linkedSongId);

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
	});

	it('refuses a replacing relink with CONFLICT and keeps the current source', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await holdPublication(linkedSongId);

		const result = await linkFolder(ctxFor(OWNER_ID), linkedSongId, 'dup-nfd', true);

		expect(result.errors?.[0]?.extensions?.code).toBe('CONFLICT');
		expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
	});

	it('marks a lost job first, so unlink proceeds once its Workflow has errored', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await holdPublication(linkedSongId);
		const liveEnv = env;
		env = {
			...liveEnv,
			PUBLISH_DRIVE_ZIP_WORKFLOW: {
				get: async () => ({ status: async () => ({ status: 'errored' }) })
			} as unknown as Env['PUBLISH_DRIVE_ZIP_WORKFLOW']
		};
		try {
			const result = await unlinkFolder(ctxFor(OWNER_ID), linkedSongId);

			expect(result.errors).toBeUndefined();
			expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBeNull();
			expect(
				await db
					.prepare(
						'SELECT status, error_code FROM drive_publications WHERE simfile_id = ?'
					)
					.bind(linkedSongId)
					.first()
			).toEqual({ status: 'FAILED', error_code: 'JOB_LOST' });
		} finally {
			env = liveEnv;
		}
	});

	it('a non-owner gets FORBIDDEN and the running publication is never reconciled', async () => {
		await setRoot(ctxFor(OWNER_ID), 'root-1');
		await holdPublication(linkedSongId);
		const liveEnv = env;
		const workflowGet = vi.fn(async () => ({ status: async () => ({ status: 'errored' }) }));
		env = {
			...liveEnv,
			PUBLISH_DRIVE_ZIP_WORKFLOW: {
				get: workflowGet
			} as unknown as Env['PUBLISH_DRIVE_ZIP_WORKFLOW']
		};
		try {
			const unlinked = await unlinkFolder(ctxFor(OTHER_ID), linkedSongId);
			const replaced = await linkFolder(ctxFor(OTHER_ID), linkedSongId, 'dup-nfd', true);

			expect(unlinked.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
			expect(replaced.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
			expect(workflowGet).not.toHaveBeenCalled();
			expect(
				await db
					.prepare('SELECT status FROM drive_publications WHERE simfile_id = ?')
					.bind(linkedSongId)
					.first()
			).toEqual({ status: 'UPLOADING' });
			expect((await simfileDbRow(linkedSongId)).google_drive_source_folder_id).toBe('song-1');
		} finally {
			env = liveEnv;
		}
	});
});
