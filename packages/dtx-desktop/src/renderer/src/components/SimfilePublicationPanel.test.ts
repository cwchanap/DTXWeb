import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/svelte';
import { tick } from 'svelte';
import en from '../lib/i18n/locales/en.json';
import jp from '../lib/i18n/locales/jp.json';
import SimfilePublicationPanel from './SimfilePublicationPanel.svelte';
import { PUBLICATION_MESSAGE_CODES } from '../services/simfilePublication';
import type { SimfilePublicationInfo } from '$lib/lib/generated/native-api-contracts';

let messages: Record<string, unknown> = en;
const resolveMessage = (key: string): string =>
	key.split('.').reduce<unknown>((value, part) => {
		return value && typeof value === 'object'
			? (value as Record<string, unknown>)[part]
			: undefined;
	}, messages) as string;

vi.mock('svelte-i18n', () => ({
	_: {
		subscribe: (callback: (translate: (key: string) => string) => void) => {
			callback(resolveMessage);
			return () => {};
		}
	}
}));

const { mockDesktopHost } = vi.hoisted(() => ({
	mockDesktopHost: {
		simfilePublication: vi.fn(),
		publishSimfile: vi.fn(),
		openAccountDriveSettings: vi.fn()
	}
}));

vi.mock('../services/desktopHost', () => ({ desktopHost: mockDesktopHost }));

const copy = en.googleDrive.publication;

const publication = (overrides: Partial<SimfilePublicationInfo> = {}): SimfilePublicationInfo => ({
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

const readOk = (data: SimfilePublicationInfo | null = publication()) => ({
	success: true,
	data,
	error: null,
	code: null
});

const publishOk = (data: SimfilePublicationInfo) => ({
	success: true,
	data,
	error: null,
	code: null
});

const publishRefused = (code: string) => ({ success: false, data: null, error: code, code });

const SAVED_LINK = 'https://drive.google.com/file/d/saved/view';
const FIRST_PUBLISHED_AT = '2026-06-02T10:00:00.000Z';
const LATER_PUBLISHED_AT = '2026-06-03T10:00:00.000Z';

const renderPanel = (overrides: Partial<Record<string, unknown>> = {}) => {
	const props = {
		simfileId: '42',
		ownerId: 'user-1',
		workspacePath: '/songs',
		isVisible: true,
		disabled: false,
		saveEdits: vi.fn(async () => ({ downloadUrl: SAVED_LINK })),
		onRecordChanged: vi.fn(),
		...overrides
	};
	const view = render(SimfilePublicationPanel, { props: props as never });
	return { ...view, props };
};

// Lets pending promises and effects run. Works with real and fake timers, so
// fake-timer tests never depend on waitFor or findBy.
const flush = async (): Promise<void> => {
	await tick();
	if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
	else await new Promise((resolve) => setTimeout(resolve, 0));
	await tick();
};

const button = (name: string): HTMLElement => screen.getByRole('button', { name });

const clickPublish = async (): Promise<void> => {
	await flush();
	await fireEvent.click(screen.getByRole('button', { name: /^(Publish|Republish|Retry)$/ }));
	await flush();
};

describe('SimfilePublicationPanel', () => {
	beforeEach(() => {
		messages = en;
		mockDesktopHost.simfilePublication.mockReset();
		mockDesktopHost.publishSimfile.mockReset();
		mockDesktopHost.openAccountDriveSettings.mockReset();
		mockDesktopHost.openAccountDriveSettings.mockResolvedValue(undefined);
		mockDesktopHost.simfilePublication.mockResolvedValue(readOk());
	});

	afterEach(() => {
		cleanup();
		vi.useRealTimers();
	});

	describe('states', () => {
		it('shows the Drive backup notice and a Publish button for a song never published', async () => {
			renderPanel();

			expect(screen.getByText(copy.notice)).toBeInTheDocument();
			const publish = await screen.findByRole('button', { name: copy.publish });
			expect(publish.tagName).toBe('BUTTON');
			await waitFor(() => expect(publish).toBeEnabled());
		});

		it('labels the button Republish when the song already has a bound archive', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ isRepublish: true }))
			);
			renderPanel();

			expect(await screen.findByRole('button', { name: copy.republish })).toBeEnabled();
		});

		it('shows preparing and keeps the button disabled while the job prepares', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'PREPARING' }))
			);
			renderPanel();

			expect(await screen.findByText(copy.preparing)).toBeInTheDocument();
			expect(button(copy.publish)).toBeDisabled();
		});

		it('shows uploading while the job uploads', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'UPLOADING', isRepublish: true }))
			);
			renderPanel();

			expect(await screen.findByText(copy.uploading)).toBeInTheDocument();
			expect(button(copy.republish)).toBeDisabled();
		});

		it('shows published for a visible song', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'PUBLISHED', isRepublish: true }))
			);
			renderPanel({ isVisible: true });

			expect(await screen.findByText(copy.published)).toBeInTheDocument();
			expect(screen.queryByText(copy.publishedHidden)).not.toBeInTheDocument();
		});

		it('says the chart is hidden when the archive was updated for a hidden song', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'PUBLISHED', isRepublish: true }))
			);
			renderPanel({ isVisible: false });

			expect(await screen.findByText(copy.publishedHidden)).toBeInTheDocument();
			expect(screen.queryByText(copy.published)).not.toBeInTheDocument();
		});

		it('shows the translated failure with Retry and the affected files', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(
					publication({
						status: 'FAILED',
						errorCode: 'SOURCE_CHANGED',
						errorPaths: ['Song/EXT.dtx', 'Song/BSC.dtx'],
						errorPathCount: 5
					})
				)
			);
			renderPanel();

			expect(await screen.findByText(copy.error.SOURCE_CHANGED)).toBeInTheDocument();
			expect(screen.getByText('Song/EXT.dtx')).toBeInTheDocument();
			expect(screen.getByText('Song/BSC.dtx')).toBeInTheDocument();
			expect(screen.getByText(copy.affectedFilesMore)).toBeInTheDocument();
			expect(button(copy.retry)).toBeEnabled();
		});

		it('tells the owner when a read fails and offers to reload the status', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue({
				success: false,
				data: null,
				error: 'offline',
				code: null
			});
			renderPanel();

			expect(await screen.findByText(copy.loadFailed)).toBeInTheDocument();
			mockDesktopHost.simfilePublication.mockResolvedValue(readOk());
			await fireEvent.click(button(copy.reload));
			await waitFor(() =>
				expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2)
			);
			expect(await screen.findByRole('button', { name: copy.publish })).toBeInTheDocument();
		});

		it('shows loading and hides Reload status while the status is read again', async () => {
			let finishRead!: (value: unknown) => void;
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce({ success: false, data: null, error: 'offline', code: null })
				.mockReturnValueOnce(new Promise((resolve) => (finishRead = resolve)));
			renderPanel();

			await fireEvent.click(await screen.findByRole('button', { name: copy.reload }));

			expect(await screen.findByText(copy.loading)).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: copy.reload })).not.toBeInTheDocument();
			finishRead(readOk());
			expect(await screen.findByRole('button', { name: copy.publish })).toBeEnabled();
		});

		it('disables Publish and explains the setup when the song cannot publish yet', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ canPublish: false }))
			);
			renderPanel();

			expect(await screen.findByText(copy.setupHint)).toBeInTheDocument();
			expect(button(copy.publish)).toBeDisabled();
			await fireEvent.click(button(copy.openSettings));
			expect(mockDesktopHost.openAccountDriveSettings).toHaveBeenCalledTimes(1);
		});

		it('disables publishing while the song is busy elsewhere', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(readOk(publication()));
			renderPanel({ disabled: true });

			expect(await screen.findByRole('button', { name: copy.publish })).toBeDisabled();
		});

		it('has an English and a Japanese message for every publication error code', () => {
			const englishErrors = en.googleDrive.publication.error as Record<string, string>;
			const japaneseErrors = jp.googleDrive.publication.error as Record<string, string>;
			for (const code of PUBLICATION_MESSAGE_CODES) {
				expect(englishErrors[code], code).toEqual(expect.any(String));
				expect(japaneseErrors[code], code).toEqual(expect.any(String));
			}
		});

		it('shows the Japanese strings when the app is in Japanese', async () => {
			messages = jp;
			renderPanel();

			expect(
				await screen.findByRole('button', { name: jp.googleDrive.publication.publish })
			).toBeEnabled();
			expect(screen.getByText(jp.googleDrive.publication.notice)).toBeInTheDocument();
		});
	});

	describe('publish', () => {
		it('saves pending edits before publishing, using the link the saved record shows', async () => {
			const saveEdits = vi.fn(async () => ({ downloadUrl: SAVED_LINK }));
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING' }))
			);
			renderPanel({ saveEdits });

			await clickPublish();

			await waitFor(() => expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(1));
			expect(saveEdits.mock.invocationCallOrder[0]).toBeLessThan(
				mockDesktopHost.publishSimfile.mock.invocationCallOrder[0]
			);
			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledWith({
				simfileId: '42',
				expectedDownloadUrl: SAVED_LINK,
				archive: undefined,
				expectedOwnerId: 'user-1'
			});
		});

		it('sends a null link when the saved song has none', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING' }))
			);
			renderPanel({ saveEdits: vi.fn(async () => ({ downloadUrl: null })) });

			await clickPublish();

			await waitFor(() =>
				expect(mockDesktopHost.publishSimfile).toHaveBeenCalledWith(
					expect.objectContaining({ expectedDownloadUrl: null })
				)
			);
		});

		it('stops when saving fails and publishes nothing', async () => {
			renderPanel({ saveEdits: vi.fn(async () => null) });

			await clickPublish();

			expect(await screen.findByText(copy.saveFailed)).toBeInTheDocument();
			expect(mockDesktopHost.publishSimfile).not.toHaveBeenCalled();
		});

		it('shows the translated message for a refused publish', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(publishRefused('PERMISSION_REQUIRED'));
			renderPanel();

			await clickPublish();

			expect(await screen.findByText(copy.error.PERMISSION_REQUIRED)).toBeInTheDocument();
		});

		it('opens the account page when the refusal is a setup problem', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(publishRefused('SETUP_REQUIRED'));
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('button', { name: copy.openSettings }));

			expect(mockDesktopHost.openAccountDriveSettings).toHaveBeenCalledTimes(1);
		});

		it('opens the account page when the ZIP is outside the publish folder', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishRefused('ARCHIVE_OUTSIDE_DESTINATION')
			);
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('button', { name: copy.openSettings }));

			expect(mockDesktopHost.openAccountDriveSettings).toHaveBeenCalledTimes(1);
		});

		it('tells the owner the link changed and reloads the song record', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(publishRefused('TARGET_CHANGED'));
			const { props } = renderPanel();

			await clickPublish();

			expect(await screen.findByText(copy.error.TARGET_CHANGED)).toBeInTheDocument();
			expect(props.onRecordChanged).toHaveBeenCalledTimes(1);
			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(1);
		});

		it('shows the song as loading until the record reload after a changed link settles', async () => {
			let finishReload!: () => void;
			const onRecordChanged = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						finishReload = resolve;
					})
			);
			mockDesktopHost.publishSimfile.mockResolvedValue(publishRefused('TARGET_CHANGED'));
			renderPanel({ onRecordChanged });

			await clickPublish();

			expect(await screen.findByText(copy.loading)).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: copy.publish })).not.toBeInTheDocument();
			finishReload();
			expect(await screen.findByRole('button', { name: copy.publish })).toBeEnabled();
		});

		it('reads the status again when a job is already running', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(publishRefused('CONFLICT'));
			renderPanel();

			await clickPublish();

			await waitFor(() =>
				expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2)
			);
		});
	});

	describe('archive choice', () => {
		it('asks which ZIP to use when the manual link needs a choice, and publishes with it', async () => {
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(publishOk(publication({ status: 'PREPARING' })));
			renderPanel();

			await clickPublish();
			const replace = await screen.findByRole('radio', { name: copy.archiveReplace });
			const create = screen.getByRole('radio', { name: copy.archiveCreate });
			expect(button(copy.publish)).toBeDisabled();

			await fireEvent.click(replace);
			await waitFor(() => expect(button(copy.publish)).toBeEnabled());
			expect(create).not.toBeChecked();
			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenLastCalledWith(
				expect.objectContaining({ archive: 'REPLACE_LINKED' })
			);
		});

		it('asks for the ZIP choice again on Retry after a job failed on the linked ZIP', async () => {
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(
					publishOk(
						publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' })
					)
				)
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'));
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveReplace }));
			await clickPublish();
			await screen.findByRole('button', { name: copy.retry });
			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(3);
			expect(mockDesktopHost.publishSimfile.mock.calls[2][0].archive).toBeUndefined();
			expect(
				await screen.findByRole('radio', { name: copy.archiveReplace })
			).not.toBeChecked();
			expect(button(copy.retry)).toBeDisabled();
		});

		it('asks for the ZIP choice again on Retry after a job failed on the archive', async () => {
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(
					publishOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_CONFLICT' }))
				)
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'));
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveCreate }));
			await clickPublish();
			await screen.findByRole('button', { name: copy.retry });
			await clickPublish();

			expect(mockDesktopHost.publishSimfile.mock.calls[2][0].archive).toBeUndefined();
			expect(
				await screen.findByRole('radio', { name: copy.archiveCreate })
			).not.toBeChecked();
		});

		it('sends no ZIP choice on Retry after an archive failure when no choice was made here', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' }))
			);
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING' }))
			);
			renderPanel();

			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(1);
			expect(mockDesktopHost.publishSimfile.mock.calls[0][0].archive).toBeUndefined();
		});

		it.each(['BAD_USER_INPUT', 'TARGET_CHANGED'])(
			'forgets the chosen ZIP after a %s refusal',
			async (code) => {
				mockDesktopHost.publishSimfile
					.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
					.mockResolvedValueOnce(publishRefused(code))
					.mockResolvedValueOnce(publishOk(publication({ status: 'PREPARING' })));
				renderPanel();

				await clickPublish();
				await fireEvent.click(
					await screen.findByRole('radio', { name: copy.archiveReplace })
				);
				await clickPublish();
				await clickPublish();

				expect(mockDesktopHost.publishSimfile.mock.calls[2][0].archive).toBeUndefined();
			}
		);

		it('forgets a ZIP choice that a refusal hides, so a later Publish sends no archive', async () => {
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(publishRefused('PERMISSION_REQUIRED'))
				.mockResolvedValueOnce(publishOk(publication({ status: 'PREPARING' })));
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveReplace }));
			await clickPublish();

			expect(await screen.findByText(copy.error.PERMISSION_REQUIRED)).toBeInTheDocument();
			expect(
				screen.queryByRole('radio', { name: copy.archiveReplace })
			).not.toBeInTheDocument();
			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(3);
			expect(mockDesktopHost.publishSimfile.mock.calls[2][0].archive).toBeUndefined();
		});

		it('asks for the ZIP choice again when the owner changes the download link before publishing', async () => {
			const CHANGED_LINK = 'https://drive.google.com/file/d/changed/view';
			const saveEdits = vi
				.fn()
				.mockResolvedValueOnce({ downloadUrl: SAVED_LINK })
				.mockResolvedValueOnce({ downloadUrl: CHANGED_LINK });
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'));
			renderPanel({ saveEdits });

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveReplace }));
			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenLastCalledWith({
				simfileId: '42',
				expectedDownloadUrl: CHANGED_LINK,
				archive: undefined,
				expectedOwnerId: 'user-1'
			});
			expect(screen.getByRole('radio', { name: copy.archiveReplace })).not.toBeChecked();
			expect(button(copy.publish)).toBeDisabled();
		});

		it('sends no archive choice when the archive is already bound', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(
					publication({
						status: 'FAILED',
						errorCode: 'ARCHIVE_NOT_FOUND',
						isRepublish: true
					})
				)
			);
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING', isRepublish: true }))
			);
			renderPanel();

			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledWith(
				expect.objectContaining({ archive: undefined })
			);
		});

		it('offers a new ZIP after the bound ZIP is gone, and publishes with CREATE_NEW', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(
					publication({ status: 'FAILED', errorCode: 'ARCHIVE_GONE', isRepublish: true })
				)
			);
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING', isRepublish: true }))
			);
			renderPanel();

			expect(await screen.findByText(copy.createNewHelp)).toBeInTheDocument();
			await fireEvent.click(button(copy.createNew));
			await flush();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(1);
			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledWith(
				expect.objectContaining({ archive: 'CREATE_NEW' })
			);
		});

		it('keeps a plain Retry after the bound ZIP is gone, so a restored ZIP publishes again', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(
					publication({ status: 'FAILED', errorCode: 'ARCHIVE_GONE', isRepublish: true })
				)
			);
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING', isRepublish: true }))
			);
			renderPanel();

			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(1);
			expect(mockDesktopHost.publishSimfile.mock.calls[0][0].archive).toBeUndefined();
		});

		it('keeps the download link on Republish after a new ZIP was published', async () => {
			vi.useFakeTimers();
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(readOk(publication()))
				.mockResolvedValueOnce(
					readOk(publication({ status: 'PUBLISHED', isRepublish: true }))
				);
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(publishOk(publication({ status: 'PREPARING' })))
				.mockResolvedValueOnce(
					publishOk(publication({ status: 'PREPARING', isRepublish: true }))
				);
			renderPanel();
			await flush();

			await clickPublish();
			await fireEvent.click(screen.getByRole('radio', { name: copy.archiveCreate }));
			await clickPublish();
			await vi.advanceTimersByTimeAsync(3000);
			await flush();
			expect(screen.getByText(copy.published)).toBeInTheDocument();

			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(3);
			expect(mockDesktopHost.publishSimfile.mock.calls[2][0].archive).toBeUndefined();
		});

		it.each(['ARCHIVE_NOT_FOUND', 'SOURCE_CHANGED'])(
			'offers no new ZIP after a %s failure',
			async (code) => {
				mockDesktopHost.simfilePublication.mockResolvedValue(
					readOk(publication({ status: 'FAILED', errorCode: code }))
				);
				renderPanel();

				expect(await screen.findByRole('button', { name: copy.retry })).toBeEnabled();
				expect(
					screen.queryByRole('button', { name: copy.createNew })
				).not.toBeInTheDocument();
			}
		);

		it('opens the account page for the song when the archive is not authorized', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' }))
			);
			renderPanel();

			await fireEvent.click(await screen.findByRole('button', { name: copy.openSettings }));

			expect(mockDesktopHost.openAccountDriveSettings).toHaveBeenCalledWith('42');
		});

		it('keeps the ZIP choice the owner made when the window regains focus during the same failure', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' }))
			);
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(publishOk(publication({ status: 'PREPARING' })));
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveCreate }));
			window.dispatchEvent(new Event('focus'));
			await flush();

			expect(screen.getByRole('radio', { name: copy.archiveCreate })).toBeChecked();
			await clickPublish();
			expect(mockDesktopHost.publishSimfile).toHaveBeenLastCalledWith(
				expect.objectContaining({ archive: 'CREATE_NEW' })
			);
		});

		it('clears the ZIP choice when another device shows a different archive failure', async () => {
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(
					readOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' }))
				)
				.mockResolvedValue(
					readOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_CONFLICT' }))
				);
			mockDesktopHost.publishSimfile.mockResolvedValueOnce(
				publishRefused('ARCHIVE_CHOICE_REQUIRED')
			);
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveCreate }));
			expect(screen.getByRole('radio', { name: copy.archiveCreate })).toBeChecked();
			window.dispatchEvent(new Event('focus'));
			await flush();

			expect(screen.getByRole('radio', { name: copy.archiveCreate })).not.toBeChecked();
			expect(button(copy.retry)).toBeDisabled();
		});

		it('clears the ZIP choice when a new job fails with the same archive error', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' }))
			);
			mockDesktopHost.publishSimfile
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'))
				.mockResolvedValueOnce(
					publishOk(
						publication({ status: 'FAILED', errorCode: 'ARCHIVE_NOT_AUTHORIZED' })
					)
				)
				.mockResolvedValueOnce(publishRefused('ARCHIVE_CHOICE_REQUIRED'));
			renderPanel();

			await clickPublish();
			await fireEvent.click(await screen.findByRole('radio', { name: copy.archiveCreate }));
			await clickPublish();
			await clickPublish();

			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledTimes(3);
			expect(mockDesktopHost.publishSimfile.mock.calls[2][0].archive).toBeUndefined();
			expect(
				await screen.findByRole('radio', { name: copy.archiveCreate })
			).not.toBeChecked();
		});
	});

	describe('account page', () => {
		it.each([
			'PERMISSION_REQUIRED',
			'RECONNECT_REQUIRED',
			'SETUP_REQUIRED',
			'DESTINATION_INVALID'
		])('opens the plain account page for %s', async (code) => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'FAILED', errorCode: code }))
			);
			renderPanel();

			await fireEvent.click(await screen.findByRole('button', { name: copy.openSettings }));

			expect(mockDesktopHost.openAccountDriveSettings.mock.calls[0]?.[0]).toBeUndefined();
		});

		it('offers Retry and no account page button for other failures', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'FAILED', errorCode: 'UPLOAD_INTERRUPTED' }))
			);
			renderPanel();

			expect(await screen.findByRole('button', { name: copy.retry })).toBeEnabled();
			expect(
				screen.queryByRole('button', { name: copy.openSettings })
			).not.toBeInTheDocument();
		});
	});

	describe('reload and polling', () => {
		it('shows a job already running after a reload, without starting another publish', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'UPLOADING', isRepublish: true }))
			);
			renderPanel();

			expect(await screen.findByText(copy.uploading)).toBeInTheDocument();
			expect(mockDesktopHost.publishSimfile).not.toHaveBeenCalled();
		});

		it('reads the status again when the window regains focus, so finished setup enables Publish', async () => {
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(readOk(publication({ canPublish: false })))
				.mockResolvedValueOnce(readOk(publication({ canPublish: true })));
			renderPanel();
			expect(await screen.findByText(copy.setupHint)).toBeInTheDocument();
			expect(button(copy.publish)).toBeDisabled();

			window.dispatchEvent(new Event('focus'));

			await waitFor(() => expect(button(copy.publish)).toBeEnabled());
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2);
		});

		it('does not read the status on focus while a job is running', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'UPLOADING', isRepublish: true }))
			);
			renderPanel();
			expect(await screen.findByText(copy.uploading)).toBeInTheDocument();

			window.dispatchEvent(new Event('focus'));
			await flush();

			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(1);
		});

		it('reads every three seconds while the job is active, and stops when it publishes', async () => {
			vi.useFakeTimers();
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(readOk(publication({ status: 'PREPARING' })))
				.mockResolvedValueOnce(readOk(publication({ status: 'UPLOADING' })))
				.mockResolvedValueOnce(
					readOk(publication({ status: 'PUBLISHED', isRepublish: true }))
				);
			renderPanel();
			await flush();
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(2999);
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			await flush();
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(3000);
			await flush();
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(3);
			expect(screen.getByText(copy.published)).toBeInTheDocument();

			await vi.advanceTimersByTimeAsync(60000);
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(3);
		});

		it('keeps polling after a read fails during a job', async () => {
			vi.useFakeTimers();
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(readOk(publication({ status: 'PREPARING' })))
				.mockRejectedValueOnce(new Error('offline'))
				.mockResolvedValueOnce(readOk(publication({ status: 'PUBLISHED' })));
			renderPanel();
			await flush();

			await vi.advanceTimersByTimeAsync(3000);
			await flush();
			await vi.advanceTimersByTimeAsync(3000);
			await flush();

			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(3);
		});

		it('stops polling when the panel is destroyed', async () => {
			vi.useFakeTimers();
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'PREPARING' }))
			);
			const { unmount } = renderPanel();
			await flush();

			unmount();
			await vi.advanceTimersByTimeAsync(9000);

			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(1);
		});

		it('refreshes the song record once when a publication it watched reaches PUBLISHED', async () => {
			vi.useFakeTimers();
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(readOk(publication()))
				.mockResolvedValueOnce(
					readOk(publication({ status: 'PUBLISHED', isRepublish: true }))
				);
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING' }))
			);
			const { props } = renderPanel();
			await flush();

			await clickPublish();
			await flush();
			await vi.advanceTimersByTimeAsync(3000);
			await flush();
			await vi.advanceTimersByTimeAsync(9000);
			await flush();

			expect(props.onRecordChanged).toHaveBeenCalledTimes(1);
		});

		it('reloads the record for a finished job read on load, and shows the result after it settles', async () => {
			let finishReload: () => void = () => undefined;
			const onRecordChanged = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						finishReload = resolve;
					})
			);
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'PUBLISHED', isRepublish: true }))
			);
			renderPanel({ isVisible: false, onRecordChanged });

			await waitFor(() => expect(onRecordChanged).toHaveBeenCalledTimes(1));
			expect(screen.getByText(copy.loading)).toBeInTheDocument();
			expect(screen.queryByText(copy.publishedHidden)).not.toBeInTheDocument();

			finishReload();
			expect(await screen.findByText(copy.publishedHidden)).toBeInTheDocument();
			expect(onRecordChanged).toHaveBeenCalledTimes(1);
		});

		it('reloads the record again when a focus read shows a newer publishedAt than the one shown', async () => {
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(
					readOk(
						publication({
							status: 'PUBLISHED',
							isRepublish: true,
							publishedAt: FIRST_PUBLISHED_AT
						})
					)
				)
				.mockResolvedValueOnce(
					readOk(
						publication({
							status: 'PUBLISHED',
							isRepublish: true,
							publishedAt: LATER_PUBLISHED_AT
						})
					)
				);
			const { props } = renderPanel();
			await waitFor(() => expect(props.onRecordChanged).toHaveBeenCalledTimes(1));

			window.dispatchEvent(new Event('focus'));

			await waitFor(() => expect(props.onRecordChanged).toHaveBeenCalledTimes(2));
			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2);
		});

		it('does not reload the record again when a focus read shows the publishedAt already shown', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(
					publication({
						status: 'PUBLISHED',
						isRepublish: true,
						publishedAt: FIRST_PUBLISHED_AT
					})
				)
			);
			const { props } = renderPanel();
			await waitFor(() => expect(props.onRecordChanged).toHaveBeenCalledTimes(1));

			window.dispatchEvent(new Event('focus'));
			await waitFor(() =>
				expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2)
			);
			await flush();

			expect(props.onRecordChanged).toHaveBeenCalledTimes(1);
		});
	});

	describe('stale results', () => {
		it('discards a status answer that arrives after the song changed', async () => {
			let resolveFirst: (value: unknown) => void = () => undefined;
			mockDesktopHost.simfilePublication
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveFirst = resolve;
					})
				)
				.mockResolvedValueOnce(readOk(publication()));
			const { rerender } = renderPanel();

			rerender({ simfileId: '43' });
			resolveFirst(readOk(publication({ status: 'PUBLISHED', isRepublish: true })));

			await waitFor(() => expect(button(copy.publish)).toBeEnabled());
			expect(screen.queryByText(copy.published)).not.toBeInTheDocument();
			expect(mockDesktopHost.simfilePublication).toHaveBeenLastCalledWith('43', 'user-1');
		});

		it('discards a publish answer that arrives after the account changed', async () => {
			let resolvePublish: (value: unknown) => void = () => undefined;
			mockDesktopHost.publishSimfile.mockReturnValue(
				new Promise((resolve) => {
					resolvePublish = resolve;
				})
			);
			const { rerender } = renderPanel();

			await clickPublish();
			rerender({ ownerId: 'user-2' });
			resolvePublish(publishOk(publication({ status: 'PREPARING' })));
			await flush();

			expect(screen.queryByText(copy.preparing)).not.toBeInTheDocument();
			expect(mockDesktopHost.publishSimfile).toHaveBeenCalledWith(
				expect.objectContaining({ expectedOwnerId: 'user-1' })
			);
		});

		it('reads the new account and workspace after a switch', async () => {
			const { rerender } = renderPanel();
			await waitFor(() =>
				expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(1)
			);

			rerender({ ownerId: 'user-2', workspacePath: '/other' });

			await waitFor(() =>
				expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2)
			);
			expect(mockDesktopHost.simfilePublication).toHaveBeenLastCalledWith('42', 'user-2');
		});

		it('reads the status once when the song switches, even though its backup folder changes too', async () => {
			const { rerender } = renderPanel({ backupFolderId: 'folder-a' });
			await waitFor(() =>
				expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(1)
			);

			rerender({ simfileId: '43', backupFolderId: 'folder-b' });
			await flush();

			expect(mockDesktopHost.simfilePublication).toHaveBeenCalledTimes(2);
			expect(mockDesktopHost.simfilePublication).toHaveBeenLastCalledWith('43', 'user-1');
		});

		it('drops a status read sent before the publish answered, so a job just started is not overwritten', async () => {
			let resolveStaleRead: (value: unknown) => void = () => undefined;
			mockDesktopHost.simfilePublication
				.mockResolvedValueOnce(readOk(publication()))
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveStaleRead = resolve;
					})
				);
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishOk(publication({ status: 'PREPARING' }))
			);
			renderPanel();
			await flush();

			window.dispatchEvent(new Event('focus'));
			await clickPublish();
			expect(await screen.findByText(copy.preparing)).toBeInTheDocument();

			resolveStaleRead(readOk(publication()));
			await flush();

			expect(screen.getByText(copy.preparing)).toBeInTheDocument();
			expect(button(copy.publish)).toBeDisabled();
		});

		it('ignores an older status answer that arrives after a newer one, so a job that started stays shown', async () => {
			let resolveOlderRead: (value: unknown) => void = () => undefined;
			mockDesktopHost.simfilePublication
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveOlderRead = resolve;
					})
				)
				.mockResolvedValueOnce(readOk(publication({ status: 'PREPARING' })));
			renderPanel();
			await flush();

			window.dispatchEvent(new Event('focus'));
			expect(await screen.findByText(copy.preparing)).toBeInTheDocument();

			resolveOlderRead(readOk(publication()));
			await flush();

			expect(screen.getByText(copy.preparing)).toBeInTheDocument();
			expect(button(copy.publish)).toBeDisabled();
		});
	});

	describe('accessibility', () => {
		it('announces status changes in a polite live region', async () => {
			mockDesktopHost.simfilePublication.mockResolvedValue(
				readOk(publication({ status: 'PREPARING' }))
			);
			renderPanel();

			const region = await screen.findByRole('status');
			expect(region).toHaveAttribute('aria-live', 'polite');
			expect(within(region).getByText(copy.preparing)).toBeInTheDocument();
		});

		it('offers the archive choice as radio buttons with a group label', async () => {
			mockDesktopHost.publishSimfile.mockResolvedValue(
				publishRefused('ARCHIVE_CHOICE_REQUIRED')
			);
			renderPanel();

			await clickPublish();

			const group = await screen.findByRole('group', { name: copy.archiveChoiceLegend });
			expect(within(group).getAllByRole('radio')).toHaveLength(2);
		});
	});
});
