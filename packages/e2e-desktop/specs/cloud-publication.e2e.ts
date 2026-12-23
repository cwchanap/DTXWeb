import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { $, browser, expect } from '@wdio/globals';

import { waitForUiDisplayed } from '../support/app';
import { removeWorkspaceSongLink, seedWorkspaceSongLink } from '../support/native';
import {
	fixtureSongTitle,
	getPreseededWorkspaceFixture,
	type WorkspaceFixture
} from '../support/workspace-fixture';

const e2eUserId = 'dtx-e2e-user';
const simfileId = '311001';
const nextDisplayId = 311002;
const savedLink = 'https://drive.google.com/file/d/e2e-saved-archive/view';
const archiveChoiceLegend =
	"This song's Drive link is a ZIP you added by hand. Choose how to publish.";
const session = {
	sessionToken: 'renderer-e2e-session-token',
	user: {
		id: e2eUserId,
		name: 'Desktop E2E',
		email: 'desktop-e2e@drumery.invalid',
		emailVerified: true,
		image: null,
		createdAt: '',
		updatedAt: ''
	}
};

// Set DTX_E2E_SCREENSHOT_DIR to save one PNG per visual state. Unset, nothing is captured.
const screenshotDir = process.env.DTX_E2E_SCREENSHOT_DIR;
const capture = async (state: string): Promise<void> => {
	if (!screenshotDir) return;
	// The publication section sits below the fold; bring it into view so the image shows it.
	await browser.execute(() => {
		document.getElementById('song-publication-heading')?.scrollIntoView({ block: 'center' });
	});
	mkdirSync(screenshotDir, { recursive: true });
	await browser.saveScreenshot(join(screenshotDir, `desktop-${state}.png`));
};

type Publication = {
	status: string | null;
	errorCode: string | null;
	errorPaths: string[];
	errorPathCount: number;
	publishedAt: string | null;
	archiveFileId: string | null;
	canPublish: boolean;
	isRepublish: boolean;
};

const publication = (overrides: Partial<Publication> = {}): Publication => ({
	status: null,
	errorCode: null,
	errorPaths: [],
	errorPathCount: 0,
	publishedAt: null,
	archiveFileId: null,
	canPublish: true,
	isRepublish: false,
	...overrides
});

const readResult = (data: Publication) => ({ success: true, data, error: null, code: null });
const publishResult = (data: Publication) => ({ success: true, data, error: null, code: null });
const refusal = (code: string) => ({ success: false, data: null, error: code, code });

const cloudSong = ({
	downloadUrl = null,
	isPublished = true
}: {
	downloadUrl?: string | null;
	isPublished?: boolean;
} = {}) => ({
	id: Number(simfileId),
	displayId: Number(simfileId),
	title: fixtureSongTitle,
	artist: 'Integration Test',
	bpm: 120,
	userId: e2eUserId,
	googleDriveFileId: null,
	isPublished,
	downloadUrl,
	previewUrl: null,
	videoPreviewUrl: null,
	publishDate: '2026-07-25',
	createdAt: '2026-07-25T00:00:00.000Z',
	updatedAt: '2026-07-25T00:00:00.000Z',
	dtxFiles: []
});

// `value` answers every call; `queue` answers the first calls in order before it. `rejects`
// answers with a Tauri error instead, so the renderer's invoke rejects.
type Answer = { value: unknown; queue?: unknown[]; rejects?: boolean };
type Answers = Record<string, Answer>;
type NativeCall = { cmd: string; args: Record<string, unknown> | null };

// Tauri sends each command as a fetch to ipc://localhost/<command> (http://ipc.localhost on
// Windows) and resolves with the response body. The page's internals object is locked, so this
// replaces window.fetch for that route only: the listed commands answer with fixed envelopes and
// never reach the native command, while every other command and request goes to the real
// backend. Calls to the stubbed commands are recorded for assertions.
const stubNativeCommands = async (answers: Answers): Promise<void> => {
	await browser.execute((table: Answers) => {
		const page = window as unknown as { __dtxNativeCalls: NativeCall[] };
		const calls: NativeCall[] = [];
		page.__dtxNativeCalls = calls;
		const realFetch = window.fetch.bind(window);
		const queues = new Map<string, unknown[]>();
		for (const [cmd, answer] of Object.entries(table)) {
			queues.set(cmd, [...(answer.queue ?? [])]);
		}
		window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url =
				typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			const match = /^(?:ipc:\/\/localhost|http:\/\/ipc\.localhost)\/([^/?#]+)$/.exec(url);
			const cmd = match ? decodeURIComponent(match[1]) : null;
			if (cmd === null || !Object.hasOwn(table, cmd)) return realFetch(input, init);
			const args =
				typeof init?.body === 'string'
					? (JSON.parse(init.body) as Record<string, unknown>)
					: null;
			calls.push({ cmd, args });
			const queue = queues.get(cmd) ?? [];
			const answer = table[cmd];
			const next = queue.length > 0 ? queue.shift() : answer?.value;
			// Tauri settles the call from the header: without "ok" the invoke rejects.
			const headers: Record<string, string> = { 'Content-Type': 'application/json' };
			if (!answer?.rejects) headers['Tauri-Response'] = 'ok';
			return Promise.resolve(new Response(JSON.stringify(next), { status: 200, headers }));
		};
	}, answers);
};

const nativeCalls = (cmd: string): Promise<NativeCall[]> =>
	browser.execute<NativeCall[], [string]>(
		(name: string) =>
			(
				(window as unknown as { __dtxNativeCalls?: NativeCall[] }).__dtxNativeCalls ?? []
			).filter((call) => call.cmd === name),
		cmd
	);

const waitForCalls = async (cmd: string, count: number): Promise<NativeCall[]> => {
	let calls: NativeCall[] = [];
	await browser.waitUntil(
		async () => {
			calls = await nativeCalls(cmd);
			return calls.length >= count;
		},
		{ timeout: 10_000, interval: 100, timeoutMsg: `Expected ${count} ${cmd} call(s)` }
	);
	return calls;
};

const defaultAnswers = (): Answers => ({
	simfile_drive_backup: {
		value: {
			simfileId,
			folderId: 'e2e-drive-folder',
			folderName: fixtureSongTitle,
			status: 'LINKED'
		}
	},
	fetch_cloud_song: { value: { success: true, cloudSongData: cloudSong() } },
	load_asset_files: { value: { success: true, data: [] } },
	get_next_display_id: { value: nextDisplayId },
	simfile_publication: { value: readResult(publication()) },
	publish_simfile: { value: publishResult(publication({ status: 'PREPARING' })) },
	update_simfile_record: {
		value: { success: true, data: cloudSong({ downloadUrl: savedLink }) }
	}
});

const openSongDetails = async (
	fixture: WorkspaceFixture,
	{
		linked = true,
		isPublished = true,
		answers = {}
	}: { linked?: boolean; isPublished?: boolean; answers?: Answers } = {}
): Promise<void> => {
	// One reload: clear the previous session and route, then load with the new session.
	await browser.execute((stored) => {
		localStorage.clear();
		window.location.hash = '';
		localStorage.setItem('auth_session', JSON.stringify(stored));
	}, session);
	if (linked) {
		await seedWorkspaceSongLink(
			fixture.songFolder,
			simfileId,
			e2eUserId,
			fixture.workspaceRoot
		);
	} else {
		await removeWorkspaceSongLink(fixture.songFolder, e2eUserId, fixture.workspaceRoot);
	}
	await browser.refresh();
	await waitForUiDisplayed('input[placeholder="Search songs and folders..."]', {
		timeoutMsg: 'Expected the authenticated E2E workspace to restore'
	});
	const base = defaultAnswers();
	base.fetch_cloud_song = {
		value: { success: true, cloudSongData: cloudSong({ isPublished }) }
	};
	await stubNativeCommands({ ...base, ...answers });
	await $(`//button[.//span[normalize-space()="${fixtureSongTitle}"]]`).click();
	await waitForUiDisplayed('h2', { text: 'Song Details' });
};

const cloudSongPattern = /zip|upload|export/i;

describe('Desktop cloud publication', function () {
	// Each test reloads the app and drives several UI transitions; the 60s default leaves too
	// little headroom on slower runners.
	this.timeout(120_000);

	let fixture: WorkspaceFixture;

	before(() => {
		fixture = getPreseededWorkspaceFixture();
	});

	it('offers Publish for a linked song that has never been published', async () => {
		await openSongDetails(fixture);

		await waitForUiDisplayed('h4', { text: 'Cloud publication' });
		await waitForUiDisplayed('button', { text: 'Publish' });
		await expect($('button=Publish')).toBeEnabled();
		expect(await $('p=Publishing failed.').isExisting()).toBe(false);
		await capture('ready-to-publish');
	});

	it('shows a local song with no cloud record as a draft without publishing', async () => {
		await openSongDetails(fixture, { linked: false });

		await waitForUiDisplayed('button', { text: 'Link to Cloud' });
		expect(await $('h4=Cloud publication').isExisting()).toBe(false);
		expect(await $('button=Publish').isExisting()).toBe(false);
		await capture('draft');
	});

	it('publishes the link saved on the record', async () => {
		await openSongDetails(fixture);

		await $('#download_link').setValue(savedLink);
		await waitForUiDisplayed('button', { text: 'Publish' });
		await $('button=Publish').click();

		const [update] = await waitForCalls('update_simfile_record', 1);
		const [publish] = await waitForCalls('publish_simfile', 1);
		expect(update?.args).toEqual({ simfileId, updateData: { downloadUrl: savedLink } });
		expect(publish?.args).toEqual({
			simfileId,
			expectedDownloadUrl: savedLink,
			archive: null,
			expectedOwnerId: e2eUserId
		});
	});

	it('follows a publish through preparing, uploading and published', async () => {
		// The first read is the one on mount. The rest are polls after the publish starts.
		await openSongDetails(fixture, {
			answers: {
				simfile_publication: {
					value: readResult(
						publication({
							status: 'PUBLISHED',
							isRepublish: true,
							archiveFileId: 'e2e-archive-file',
							publishedAt: '2026-12-22T00:00:00Z'
						})
					),
					queue: [
						readResult(publication()),
						readResult(publication({ status: 'PREPARING' })),
						readResult(publication({ status: 'UPLOADING' })),
						readResult(publication({ status: 'UPLOADING' })),
						readResult(
							publication({
								status: 'PUBLISHED',
								isRepublish: true,
								archiveFileId: 'e2e-archive-file',
								publishedAt: '2026-12-22T00:00:00Z'
							})
						)
					]
				}
			}
		});

		await waitForUiDisplayed('button', { text: 'Publish' });
		await $('button=Publish').click();

		await waitForUiDisplayed('p', { text: 'Preparing the archive…' });
		await capture('preparing');
		await waitForUiDisplayed('p', { text: 'Uploading the archive…' });
		await capture('uploading');
		await waitForUiDisplayed('p', { text: 'Published.' });
		await waitForUiDisplayed('button', { text: 'Republish' });
		await capture('published');
	});

	it('shows the hidden state when the archive is updated for a hidden song', async () => {
		await openSongDetails(fixture, {
			isPublished: false,
			answers: {
				simfile_publication: {
					value: readResult(
						publication({
							status: 'PUBLISHED',
							isRepublish: true,
							archiveFileId: 'e2e-archive-file',
							publishedAt: '2026-12-22T00:00:00Z'
						})
					)
				}
			}
		});

		await waitForUiDisplayed('p', { text: 'Archive updated. This chart is hidden.' });
		await capture('published-hidden');
	});

	it('shows a failed publish with the affected files and offers Retry', async () => {
		await openSongDetails(fixture, {
			answers: {
				simfile_publication: {
					value: readResult(
						publication({
							status: 'FAILED',
							errorCode: 'INVALID_REFERENCE',
							errorPaths: ['preview.wav', 'missing-bgm.ogg'],
							errorPathCount: 3
						})
					)
				}
			}
		});

		await waitForUiDisplayed('p', { text: 'Publishing failed.' });
		await waitForUiDisplayed('p', { text: 'Affected files:' });
		await expect($('li=preview.wav')).toBeDisplayed();
		await expect($('li=missing-bgm.ogg')).toBeDisplayed();
		await expect($('p=…and 1 more.')).toBeDisplayed();
		await capture('failed');

		await $('button=Retry').click();
		const [publish] = await waitForCalls('publish_simfile', 1);
		expect(publish?.args?.archive).toBeNull();
	});

	const publishWithArchiveChoice = async (choice: 'REPLACE_LINKED' | 'CREATE_NEW') => {
		await openSongDetails(fixture, {
			answers: {
				publish_simfile: {
					value: publishResult(publication({ status: 'PREPARING' })),
					queue: [refusal('ARCHIVE_CHOICE_REQUIRED')]
				}
			}
		});

		await waitForUiDisplayed('button', { text: 'Publish' });
		await $('button=Publish').click();
		await waitForUiDisplayed('legend', { text: archiveChoiceLegend });
		await expect($('button=Publish')).toBeDisabled();

		await $(`input[name="archive-choice"][value="${choice}"]`).click();
		await expect($(`input[name="archive-choice"][value="${choice}"]`)).toBeSelected();
		await expect($('button=Publish')).toBeEnabled();
		await capture('archive-choice');

		await $('button=Publish').click();
		const calls = await waitForCalls('publish_simfile', 2);
		expect(calls[1]?.args?.archive).toBe(choice);
		await $(`legend=${archiveChoiceLegend}`).waitForExist({ reverse: true });
	};

	it('replaces the linked ZIP when the owner chooses that', async () => {
		await publishWithArchiveChoice('REPLACE_LINKED');
	});

	it('creates a new ZIP when the owner chooses that', async () => {
		await publishWithArchiveChoice('CREATE_NEW');
	});

	it('keeps the display ID Retry button on one line when the next ID cannot be fetched', async () => {
		await openSongDetails(fixture, {
			linked: false,
			answers: { get_next_display_id: { value: null, rejects: true } }
		});

		const retry = await $('button=Retry');
		await retry.waitForDisplayed();
		await capture('display-id-error');
		// One line of text-sm inside the button's padding is about 28px. A label that wraps
		// onto a second line is at least 48px.
		expect(await retry.getSize('height')).toBeLessThanOrEqual(32);
	});

	it('has no song ZIP export or local Drive upload in Song Details, the command palette or Settings', async () => {
		await openSongDetails(fixture);
		await waitForUiDisplayed('h4', { text: 'Cloud publication' });

		const songDetailsControls = await browser.execute(() =>
			Array.from(
				document.querySelectorAll('.song-details button, .song-details [role="button"]')
			).map(
				(element) =>
					`${element.getAttribute('aria-label') ?? ''} ${element.textContent ?? ''}`
			)
		);
		expect(songDetailsControls.filter((label) => cloudSongPattern.test(label))).toEqual([]);

		// The palette opens from Library with the song still selected. The old "Export Selected
		// Song" command appeared only then, and Settings clears the selection, so this check must
		// come before Settings. The empty query must return options, or the filters prove nothing.
		await $('button[aria-label="Open command palette"]').click();
		const search = await $('input[aria-label="Command palette search"]');
		await search.waitForDisplayed();
		for (const query of ['', 'zip', 'upload', 'export']) {
			await search.setValue(query);
			const options = await browser.execute(() =>
				Array.from(document.querySelectorAll('[role="option"]')).map(
					(element) => element.getAttribute('aria-label') ?? ''
				)
			);
			if (query === '') expect(options.length).toBeGreaterThan(0);
			expect(options.filter((label) => cloudSongPattern.test(label))).toEqual([]);
		}
		await browser.keys('Escape');
		await search.waitForExist({ reverse: true });

		await $('button[aria-label="Settings"]').click();
		await waitForUiDisplayed('h2', { text: 'Settings' });
		const settingsText = await browser.execute(() => document.body.innerText);
		expect(settingsText).not.toMatch(cloudSongPattern);
		expect(settingsText).not.toContain('Export Settings');
		expect(settingsText).not.toContain('Connect Google Drive');
		await capture('settings');
	});
});
