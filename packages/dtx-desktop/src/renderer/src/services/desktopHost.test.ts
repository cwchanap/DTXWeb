import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { getVersion, getTauriVersion } from '@tauri-apps/api/app';
import { desktopHost, setDesktopHostRuntimeForTests, type DesktopHostRuntime } from './desktopHost';

vi.mock('@tauri-apps/api/core', () => ({
	invoke: vi.fn()
}));

vi.mock('@tauri-apps/api/app', () => ({
	getVersion: vi.fn(),
	getTauriVersion: vi.fn()
}));

const makeRuntime = (): DesktopHostRuntime => ({
	kind: 'tauri',
	invoke: vi.fn(),
	send: vi.fn(),
	getPlatform: vi.fn(() => 'darwin'),
	getVersions: vi.fn(async () => ({ app: '1.0.0', tauri: '2' })),
	onWindowCloseRequested: vi.fn(),
	destroyWindow: vi.fn()
});

describe('desktopHost', () => {
	let runtime: DesktopHostRuntime;

	beforeEach(() => {
		runtime = makeRuntime();
		setDesktopHostRuntimeForTests(runtime);
	});

	afterEach(() => {
		setDesktopHostRuntimeForTests(null);
		vi.restoreAllMocks();
		delete window.__TAURI__;
	});

	it('maps selectFolder to the Tauri command', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ canceled: false, filePaths: ['/songs'] });

		await expect(desktopHost.selectFolder()).resolves.toEqual({
			canceled: false,
			filePaths: ['/songs']
		});
		expect(runtime.invoke).toHaveBeenCalledWith('select_folder');
	});

	it('keeps workspace selection separate from generic folder selection', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ canceled: false, filePaths: ['/songs'] });

		await desktopHost.selectWorkspaceFolder();
		expect(runtime.invoke).toHaveBeenLastCalledWith('select_workspace_folder');

		await desktopHost.selectFolder();
		expect(runtime.invoke).toHaveBeenLastCalledWith('select_folder');
	});

	it('maps managed workspace state commands to Tauri', async () => {
		vi.mocked(runtime.invoke).mockResolvedValueOnce('/songs').mockResolvedValueOnce(undefined);

		await expect(desktopHost.getWorkspaceRoot()).resolves.toBe('/songs');
		await expect(desktopHost.clearWorkspaceRoot()).resolves.toBeUndefined();

		expect(runtime.invoke).toHaveBeenNthCalledWith(1, 'get_workspace_root');
		expect(runtime.invoke).toHaveBeenNthCalledWith(2, 'clear_workspace_root');
	});

	it('maps switchTrustedWorkspace to the Tauri command with the bookmark id', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ outcome: 'ok', path: '/canonical' });

		await desktopHost.switchTrustedWorkspace('bookmark-id');

		expect(runtime.invoke).toHaveBeenLastCalledWith('switch_trusted_workspace', {
			id: 'bookmark-id'
		});
	});

	it('maps getCurrentWorkspaceRootId to the Tauri command', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue('native-root-id');

		await expect(desktopHost.getCurrentWorkspaceRootId()).resolves.toBe('native-root-id');
		expect(runtime.invoke).toHaveBeenLastCalledWith('get_current_workspace_root_id');
	});

	it('maps bookmarkCurrentRoot to the Tauri command with a name', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ id: 'new-id', path: '/foo', name: 'Foo' });

		await desktopHost.bookmarkCurrentRoot('Foo');

		expect(runtime.invoke).toHaveBeenLastCalledWith('bookmark_current_root', { name: 'Foo' });
	});

	it('maps renameBookmark to the Tauri command with id and name', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue(undefined);

		await desktopHost.renameBookmark('bm-id', 'Renamed');

		expect(runtime.invoke).toHaveBeenLastCalledWith('rename_bookmark', {
			id: 'bm-id',
			name: 'Renamed'
		});
	});

	it('maps removeBookmark to the Tauri command with id', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue(undefined);

		await desktopHost.removeBookmark('bm-id');

		expect(runtime.invoke).toHaveBeenLastCalledWith('remove_bookmark', { id: 'bm-id' });
	});

	it('maps listBookmarks to the Tauri command', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue([{ id: 'a', path: '/a', name: 'A' }]);

		await expect(desktopHost.listBookmarks()).resolves.toEqual([
			{ id: 'a', path: '/a', name: 'A' }
		]);
		expect(runtime.invoke).toHaveBeenLastCalledWith('list_bookmarks');
	});

	it('maps checkForUpdate to the Tauri command and returns an update when available', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({
			success: true,
			available: true,
			version: '2.0.0',
			body: 'release notes',
			date: '2026-06-18'
		});

		await expect(desktopHost.checkForUpdate()).resolves.toEqual({
			success: true,
			available: true,
			version: '2.0.0',
			body: 'release notes',
			date: '2026-06-18'
		});

		expect(runtime.invoke).toHaveBeenCalledWith('check_for_update');
	});

	it('maps checkForUpdate to the Tauri command when no update is available', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ success: true, available: false });

		await expect(desktopHost.checkForUpdate()).resolves.toEqual({
			success: true,
			available: false
		});
	});

	it('maps checkForUpdate to the Tauri command when the updater is unavailable', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({
			success: false,
			available: false,
			error: 'updater disabled'
		});

		await expect(desktopHost.checkForUpdate()).resolves.toEqual({
			success: false,
			available: false,
			error: 'updater disabled'
		});
	});

	it('maps renderer methods to Tauri snake_case commands', async () => {
		const expectTauriInvoke = async (
			returnValue: unknown,
			call: () => Promise<unknown>,
			command: string,
			args?: Record<string, unknown>
		) => {
			vi.mocked(runtime.invoke).mockResolvedValueOnce(returnValue);

			await call();

			if (args === undefined) {
				expect(runtime.invoke).toHaveBeenLastCalledWith(command);
				return;
			}

			expect(runtime.invoke).toHaveBeenLastCalledWith(command, args);
		};

		await expectTauriInvoke(
			{ success: true },
			() => desktopHost.openFolder('/songs'),
			'open_folder',
			{
				folderPath: '/songs'
			}
		);
		await expectTauriInvoke(
			[],
			() => desktopHost.listDirectories('/songs'),
			'list_directories',
			{
				dirPath: '/songs'
			}
		);
		await expectTauriInvoke({}, () => desktopHost.listDirectory('/songs'), 'list_directory', {
			dirPath: '/songs'
		});
		await expectTauriInvoke(
			{},
			() => desktopHost.loadTreeStructure('/songs', 'DTXFiles.A'),
			'load_tree_structure',
			{
				basePath: '/songs',
				pathParts: ['DTXFiles.A']
			}
		);
		await expectTauriInvoke({}, () => desktopHost.listFiles('/songs/A'), 'list_files', {
			dirPath: '/songs/A'
		});
		await expectTauriInvoke(
			{},
			() => desktopHost.getSkinAsset('default/Graphics/7_pads.png'),
			'get_skin_asset',
			{
				assetPath: 'default/Graphics/7_pads.png'
			}
		);
		await expectTauriInvoke(
			{},
			() => desktopHost.parseDtxFiles('/songs/A'),
			'parse_dtx_files',
			{
				folderPath: '/songs/A'
			}
		);
		await expectTauriInvoke(
			true,
			() =>
				desktopHost.validateSession({
					sessionToken: 'opaque-token',
					user: { id: 'user-1' }
				}),
			'validate_session',
			{
				sessionData: {
					sessionToken: 'opaque-token',
					user: { id: 'user-1' }
				}
			}
		);
		await expectTauriInvoke(
			{
				userCode: 'ABCD-EFGH',
				verificationUri: 'https://dtx.example.com/app/desktop-auth',
				verificationUriComplete:
					'https://dtx.example.com/app/desktop-auth?user_code=ABCD-EFGH',
				expiresAt: '2026-08-20T00:15:00.000Z'
			},
			() => desktopHost.beginDeviceAuthorization(),
			'begin_device_authorization'
		);
		await expectTauriInvoke(
			{ status: 'pending', retryAfterMs: 1000 },
			() => desktopHost.pollDeviceAuthorization(),
			'poll_device_authorization'
		);
		await expectTauriInvoke(
			true,
			() => desktopHost.cancelDeviceAuthorization(),
			'cancel_device_authorization'
		);
		await expectTauriInvoke({}, () => desktopHost.getCurrentSession(), 'get_current_session');
		await expectTauriInvoke(true, () => desktopHost.logoutSession(), 'logout_session');
		await expectTauriInvoke([], () => desktopHost.fetchUserSimfiles(), 'fetch_user_simfiles');
		await expectTauriInvoke(
			'https://files/42/preview.jpg',
			() => desktopHost.getPreviewUrl(42),
			'get_preview_url',
			{
				simfileId: 42
			}
		);
		await expectTauriInvoke(
			'https://files/42/preview.mp3',
			() => desktopHost.getSoundPreviewUrl(42),
			'get_sound_preview_url',
			{
				simfileId: 42
			}
		);
		await expectTauriInvoke([], () => desktopHost.loadAssetFiles('42'), 'load_asset_files', {
			simfileId: '42'
		});
		await expectTauriInvoke(
			{ success: true },
			() => desktopHost.createSong({ selectedPath: '/songs' }),
			'create_song',
			{
				options: { selectedPath: '/songs' }
			}
		);
		await expectTauriInvoke(
			{ success: true },
			() =>
				desktopHost.createSimfileRecord({
					title: 'Song',
					artist: 'Artist',
					bpm: 120,
					displayId: null,
					publishDate: '',
					downloadUrl: '',
					videoPreviewUrl: '',
					levels: []
				}),
			'create_simfile_record',
			{
				simfileData: {
					title: 'Song',
					artist: 'Artist',
					bpm: 120,
					displayId: null,
					publishDate: '',
					downloadUrl: '',
					videoPreviewUrl: '',
					levels: []
				}
			}
		);
		await expectTauriInvoke(43, () => desktopHost.getNextDisplayId(), 'get_next_display_id');
		await expectTauriInvoke(
			{ success: true, data: [] },
			() =>
				desktopHost.searchCloudSongs({
					query: 'song',
					limit: 20,
					excludeLinkedSongIds: ['42']
				}),
			'search_cloud_songs',
			{
				query: 'song',
				limit: 20,
				excludeLinkedSongIds: ['42']
			}
		);
		await expectTauriInvoke(
			{ success: true },
			() => desktopHost.fetchCloudSong('42'),
			'fetch_cloud_song',
			{
				cloudSongId: '42'
			}
		);
		await expectTauriInvoke(
			{ success: true },
			() =>
				desktopHost.updateSimfileRecord({
					simfileId: '42',
					updateData: { title: 'Updated' }
				}),
			'update_simfile_record',
			{
				simfileId: '42',
				updateData: { title: 'Updated' }
			}
		);
		await expectTauriInvoke(
			{ success: true },
			() => desktopHost.uploadFile('EXT.DTX', '/songs/A', '42'),
			'upload_file',
			{
				fileName: 'EXT.DTX',
				songFolderPath: '/songs/A',
				simfileId: '42'
			}
		);
		await expectTauriInvoke(
			{ success: true },
			() => desktopHost.uploadFile('EXT.DTX', '/songs/A', '42', 'ext.dtx'),
			'upload_file',
			{
				fileName: 'EXT.DTX',
				songFolderPath: '/songs/A',
				simfileId: '42',
				targetFileName: 'ext.dtx'
			}
		);
		await expectTauriInvoke(
			'/path/songs.db',
			() => desktopHost.defaultDtxmaniaDbPath(),
			'default_dtxmania_db_path'
		);
		await expectTauriInvoke(
			{ canceled: false, filePaths: ['/path/songs.db'] },
			() => desktopHost.selectDtxmaniaDb(),
			'select_dtxmania_db'
		);
		await expectTauriInvoke(
			[],
			() => desktopHost.parseDtxmaniaScores('/path/songs.db'),
			'parse_dtxmania_scores',
			{ dbPath: '/path/songs.db' }
		);
		await expectTauriInvoke(
			{ success: true, data: [] },
			() => desktopHost.fetchCloudSongCharts('42'),
			'fetch_cloud_song_charts',
			{ cloudSongId: '42' }
		);
		await expectTauriInvoke(
			{ success: true, data: { updatedCharts: 1 } },
			() => desktopHost.uploadScores({ charts: [] }),
			'upload_scores',
			{ payload: { charts: [] } }
		);
		await expectTauriInvoke(
			{ ['Played SongArtist A']: '42' },
			() => desktopHost.readScoreSongLinks(),
			'read_score_song_links'
		);
	});

	it('maps writeScoreSongLinks to a fire-and-forget send command', async () => {
		await desktopHost.writeScoreSongLinks({ ['Played SongArtist A']: '42' });
		expect(runtime.send).toHaveBeenCalledWith('write_score_song_links', {
			links: { ['Played SongArtist A']: '42' }
		});
	});

	it('maps multi-part pathExists arguments for Tauri', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ exists: true, error: null });

		await expect(desktopHost.pathExists('/songs', 'DTXFiles.foo')).resolves.toEqual({
			exists: true,
			error: null
		});
		expect(runtime.invoke).toHaveBeenCalledWith('path_exists', {
			basePath: '/songs',
			pathParts: ['DTXFiles.foo']
		});
	});

	it('maps readFile to the host command without renderer trust state', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({
			kind: 'text',
			error: null,
			content: '#TITLE: Song'
		});

		await expect(desktopHost.readFile('/songs/a.dtx')).resolves.toEqual({
			kind: 'text',
			error: null,
			content: '#TITLE: Song'
		});
		expect(runtime.invoke).toHaveBeenCalledWith('read_file', {
			filePath: '/songs/a.dtx'
		});
	});

	it('maps writeFile to the write_file command with camelCase args', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ kind: 'written' });

		await expect(desktopHost.writeFile('/songs/a.dtx', [35, 36], true)).resolves.toEqual({
			kind: 'written'
		});
		expect(runtime.invoke).toHaveBeenCalledWith('write_file', {
			filePath: '/songs/a.dtx',
			content: [35, 36],
			allowReplace: true
		});
	});

	it('registers window close requests and destroys the window through the runtime', async () => {
		const unlisten = vi.fn();
		vi.mocked(runtime.onWindowCloseRequested).mockResolvedValue(unlisten);
		vi.mocked(runtime.destroyWindow).mockResolvedValue(undefined);
		const shouldClose = async (): Promise<boolean> => false;

		await expect(desktopHost.onWindowCloseRequested(shouldClose)).resolves.toBe(unlisten);
		expect(runtime.onWindowCloseRequested).toHaveBeenCalledWith(shouldClose);

		await desktopHost.destroyWindow();
		expect(runtime.destroyWindow).toHaveBeenCalledTimes(1);
	});

	it('normalizes Tauri readFile binary arrays into Uint8Array content', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({
			kind: 'binary',
			error: null,
			content: [1, 2, 3]
		});

		const result = await desktopHost.readFile('/songs/snare.wav');

		expect(result.kind).toBe('binary');
		expect(result.error).toBeNull();
		expect(result.content).toBeInstanceOf(Uint8Array);
		expect([...result.content]).toEqual([1, 2, 3]);
		expect(runtime.invoke).toHaveBeenCalledWith('read_file', {
			filePath: '/songs/snare.wav'
		});
	});

	it('never includes a renderer-controlled root in an IPC payload', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ exists: true, error: null });

		await desktopHost.pathExists('/songs', 'song');

		for (const call of vi.mocked(runtime.invoke).mock.calls) {
			const payload = call[1] as Record<string, unknown> | undefined;
			expect(Object.keys(payload ?? {})).not.toContain('workspace' + 'Root');
		}
	});

	it('maps HPA-1191 Drive backup commands to native IPC without renderer identity data', async () => {
		vi.mocked(runtime.invoke)
			.mockResolvedValueOnce([{ path: 'Artist/Song', status: 'UNIQUE' }])
			.mockResolvedValueOnce({ simfileId: '42', folderId: 'song-1', status: 'LINKED' })
			.mockResolvedValueOnce({ success: true })
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce({ success: true, simfileId: '99' })
			.mockResolvedValueOnce(undefined);

		await desktopHost.discoverBackupFolders(['/songs/Artist/Song', '/etc/passwd']);
		await desktopHost.simfileDriveBackup('42');
		await desktopHost.linkBackupFolder({ simfileId: '42', folderId: 'song-1', replace: true });
		await desktopHost.unlinkBackupFolder('42');
		await desktopHost.createLinkedDraft(
			{
				title: 'Draft',
				artist: 'Artist',
				bpm: 140,
				displayId: null,
				folderId: 'song-2',
				levels: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
			},
			'user-1'
		);
		await desktopHost.openAccountDriveSettings();

		expect(runtime.invoke.mock.calls).toEqual([
			['discover_backup_folders', { songPaths: ['/songs/Artist/Song', '/etc/passwd'] }],
			['simfile_drive_backup', { simfileId: '42' }],
			['link_backup_folder', { simfileId: '42', folderId: 'song-1', replace: true }],
			['unlink_backup_folder', { simfileId: '42' }],
			[
				'create_linked_draft',
				{
					draft: {
						title: 'Draft',
						artist: 'Artist',
						bpm: 140,
						displayId: null,
						folderId: 'song-2',
						levels: [{ label: 'BSC', level: 5.5, fileName: 'basic.dtx' }]
					},
					expectedOwnerId: 'user-1'
				}
			],
			['open_account_drive_settings', { simfileId: null }]
		]);
		// The draft payload carries no local path and no identity/root fields:
		// native owns workspace containment and the publisher stays untouched.
		const draftPayload = (
			runtime.invoke.mock.calls[4]?.[1] as { draft: Record<string, unknown> }
		).draft;
		expect(Object.keys(draftPayload)).not.toContain('songPath');
		expect(Object.keys(draftPayload)).not.toContain('userId');
		expect(Object.keys(draftPayload)).not.toContain('workspaceRoot');
	});

	it('forwards the optional publish date and links on a linked draft', async () => {
		vi.mocked(runtime.invoke).mockResolvedValueOnce({ success: true, simfileId: '99' });

		await desktopHost.createLinkedDraft(
			{
				title: 'Draft',
				artist: 'Artist',
				bpm: 140,
				displayId: null,
				folderId: 'song-2',
				levels: [],
				publishDate: '2026-12-01',
				downloadUrl: 'https://drive.google.com/uc?id=zip-1',
				videoPreviewUrl: 'https://www.youtube.com/watch?v=preview'
			},
			'user-1'
		);

		expect(runtime.invoke).toHaveBeenLastCalledWith('create_linked_draft', {
			draft: {
				title: 'Draft',
				artist: 'Artist',
				bpm: 140,
				displayId: null,
				folderId: 'song-2',
				levels: [],
				publishDate: '2026-12-01',
				downloadUrl: 'https://drive.google.com/uc?id=zip-1',
				videoPreviewUrl: 'https://www.youtube.com/watch?v=preview'
			},
			expectedOwnerId: 'user-1'
		});
	});

	it('sends publish, publication and archive-authorization requests with explicit nulls', async () => {
		const envelope = { success: true, data: null, error: null, code: null };
		vi.mocked(runtime.invoke)
			.mockResolvedValueOnce(envelope)
			.mockResolvedValueOnce(envelope)
			.mockResolvedValueOnce(envelope)
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce(undefined);

		await desktopHost.publishSimfile({
			simfileId: '42',
			expectedDownloadUrl: null,
			expectedOwnerId: 'user-1'
		});
		await desktopHost.publishSimfile({
			simfileId: '42',
			expectedDownloadUrl: 'https://drive.google.com/uc?id=zip-1',
			archive: 'REPLACE_LINKED',
			expectedOwnerId: 'user-1'
		});
		await desktopHost.simfilePublication('42', 'user-1');
		await desktopHost.openAccountDriveSettings();
		await desktopHost.openAccountDriveSettings('7');

		expect(runtime.invoke.mock.calls).toEqual([
			[
				'publish_simfile',
				{
					simfileId: '42',
					expectedDownloadUrl: null,
					archive: null,
					expectedOwnerId: 'user-1'
				}
			],
			[
				'publish_simfile',
				{
					simfileId: '42',
					expectedDownloadUrl: 'https://drive.google.com/uc?id=zip-1',
					archive: 'REPLACE_LINKED',
					expectedOwnerId: 'user-1'
				}
			],
			['simfile_publication', { simfileId: '42', expectedOwnerId: 'user-1' }],
			['open_account_drive_settings', { simfileId: null }],
			['open_account_drive_settings', { simfileId: '7' }]
		]);
	});

	it('maps workspace song-link commands; writes carry expected scope for native comparison only', async () => {
		vi.mocked(runtime.invoke)
			.mockResolvedValueOnce({ '/songs/SongA': '42' })
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce('set')
			.mockResolvedValueOnce('removed');

		await expect(desktopHost.readWorkspaceSongLinks(['/songs/SongA'])).resolves.toEqual({
			'/songs/SongA': '42'
		});
		await desktopHost.setWorkspaceSongLink('/songs/SongA', '42', 'user-1', '/ws');
		// Conditional retain set reports set/changed (never overwrites a
		// newer association).
		await expect(
			desktopHost.setWorkspaceSongLinkIfCurrent('/songs/SongA', '42', 'user-1', '/ws')
		).resolves.toBe('set');
		// Conditional remove reports removed/absent/changed.
		await expect(
			desktopHost.removeWorkspaceSongLink('/songs/SongA', '42', 'user-1', '/ws')
		).resolves.toBe('removed');

		expect(runtime.invoke.mock.calls).toEqual([
			['read_workspace_song_links', { songPaths: ['/songs/SongA'] }],
			[
				'set_workspace_song_link',
				{
					songPath: '/songs/SongA',
					simfileId: '42',
					expectedOwnerId: 'user-1',
					expectedWorkspaceRoot: '/ws'
				}
			],
			[
				'set_workspace_song_link_if_current',
				{
					songPath: '/songs/SongA',
					simfileId: '42',
					expectedOwnerId: 'user-1',
					expectedWorkspaceRoot: '/ws'
				}
			],
			[
				'remove_workspace_song_link',
				{
					songPath: '/songs/SongA',
					expectedSimfileId: '42',
					expectedOwnerId: 'user-1',
					expectedWorkspaceRoot: '/ws'
				}
			]
		]);
		// Expected scope is comparison-only: no bare identity keys are sent.
		for (const [, payload] of runtime.invoke.mock.calls) {
			const keys = Object.keys((payload ?? {}) as Record<string, unknown>);
			expect(keys).not.toContain('userId');
			expect(keys).not.toContain('workspaceRoot');
			expect(keys).not.toContain('root');
		}
	});

	it('uses send for external URLs', async () => {
		await desktopHost.openExternalUrl('https://example.com/login');
		expect(runtime.send).toHaveBeenCalledWith('open_external_url', {
			url: 'https://example.com/login'
		});
	});

	it('uses Tauri runtime when the global Tauri marker is present', async () => {
		setDesktopHostRuntimeForTests(null);
		Object.defineProperty(window, '__TAURI__', {
			configurable: true,
			value: {}
		});
		vi.mocked(tauriInvoke).mockResolvedValue({ canceled: false, filePaths: ['/songs'] });

		await expect(desktopHost.selectFolder()).resolves.toEqual({
			canceled: false,
			filePaths: ['/songs']
		});
		expect(tauriInvoke).toHaveBeenCalledWith('select_folder');
	});

	it('uses the Tauri runtime when the global Tauri marker is absent', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(tauriInvoke).mockResolvedValue({
			canceled: false,
			filePaths: ['/songs']
		});

		await expect(desktopHost.selectFolder()).resolves.toEqual({
			canceled: false,
			filePaths: ['/songs']
		});
		expect(tauriInvoke).toHaveBeenCalledWith('select_folder');
	});

	it('passes args through Tauri invoke when the command has arguments', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(tauriInvoke).mockResolvedValue({ success: true, error: undefined });

		await desktopHost.openFolder('/songs');
		expect(tauriInvoke).toHaveBeenCalledWith('open_folder', { folderPath: '/songs' });
	});

	it('routes send calls through tauriInvoke for fire-and-forget commands', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(tauriInvoke).mockResolvedValue(undefined);

		await desktopHost.openExternalUrl('https://example.com');
		expect(tauriInvoke).toHaveBeenCalledWith('open_external_url', {
			url: 'https://example.com'
		});
	});

	it('normalizes readFile text results through the Tauri runtime without conversion', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(tauriInvoke).mockResolvedValue({
			kind: 'text',
			error: null,
			content: '#TITLE Test'
		});

		const result = await desktopHost.readFile('/songs/a.dtx');
		expect(result.kind).toBe('text');
		expect(result.content).toBe('#TITLE Test');
	});

	it('normalizes readFile error results through the Tauri runtime without conversion', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(tauriInvoke).mockResolvedValue({
			kind: 'error',
			error: 'permission-denied',
			content: ''
		});

		const result = await desktopHost.readFile('/songs/a.dtx');
		expect(result.kind).toBe('error');
		expect(result.error).toBe('permission-denied');
	});

	it('accepts a string argument for fetchCloudSong', async () => {
		vi.mocked(runtime.invoke).mockResolvedValue({ success: true });

		await desktopHost.fetchCloudSong('42');

		expect(runtime.invoke).toHaveBeenCalledWith('fetch_cloud_song', { cloudSongId: '42' });
	});

	it('resolves app and tauri versions from the Tauri runtime', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(getVersion).mockResolvedValue('2.1.0');
		vi.mocked(getTauriVersion).mockResolvedValue('2.4.1');

		await expect(desktopHost.getVersions()).resolves.toEqual({
			app: '2.1.0',
			tauri: '2.4.1'
		});
	});

	it('falls back to null versions when Tauri version APIs reject', async () => {
		setDesktopHostRuntimeForTests(null);
		vi.mocked(getVersion).mockRejectedValue(new Error('unavailable'));
		vi.mocked(getTauriVersion).mockRejectedValue(new Error('unavailable'));

		await expect(desktopHost.getVersions()).resolves.toEqual({
			app: null,
			tauri: null
		});
	});

	it('detects darwin platform from navigator', () => {
		setDesktopHostRuntimeForTests(null);
		vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');

		expect(desktopHost.getPlatform()).toBe('darwin');
	});

	it('detects win32 platform from navigator', () => {
		setDesktopHostRuntimeForTests(null);
		vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');

		expect(desktopHost.getPlatform()).toBe('win32');
	});

	it('detects linux platform from navigator', () => {
		setDesktopHostRuntimeForTests(null);
		vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64');

		expect(desktopHost.getPlatform()).toBe('linux');
	});

	it('returns the raw platform string when no known platform matches', () => {
		setDesktopHostRuntimeForTests(null);
		vi.spyOn(navigator, 'platform', 'get').mockReturnValue('SunOS');

		expect(desktopHost.getPlatform()).toBe('sunos');
	});

	it('returns unknown when navigator is undefined', () => {
		setDesktopHostRuntimeForTests(null);
		const originalNavigator = globalThis.navigator;
		Object.defineProperty(globalThis, 'navigator', {
			value: undefined,
			configurable: true,
			writable: true
		});

		expect(desktopHost.getPlatform()).toBe('unknown');

		Object.defineProperty(globalThis, 'navigator', {
			value: originalNavigator,
			configurable: true,
			writable: true
		});
	});
});
