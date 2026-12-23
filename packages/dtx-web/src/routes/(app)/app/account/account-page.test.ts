import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

const pageMock = vi.hoisted(() => ({
	url: new URL('http://localhost/app/account')
}));

const authClientMock = vi.hoisted(() => ({
	listAccounts: vi.fn(),
	linkSocial: vi.fn()
}));

vi.mock('$app/stores', () => ({
	page: {
		subscribe: (run: (value: unknown) => void) => {
			run({ url: pageMock.url });
			return () => {};
		}
	}
}));

const replaceStateMock = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({
	replaceState: replaceStateMock
}));

const webEnvMock = vi.hoisted(() => ({
	PUBLIC_DTX_API_URL: 'http://localhost:8787',
	PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED: 'true',
	PUBLIC_GOOGLE_PICKER_API_KEY: 'picker-key',
	PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER: '1234'
}));

const publishMock = vi.hoisted(() => ({
	createToken: vi.fn(),
	setFolder: vi.fn(),
	pickFolder: vi.fn(),
	pickFile: vi.fn()
}));

const archiveMock = vi.hoisted(() => ({
	get: vi.fn()
}));

const statusMock = vi.hoisted(() => ({
	info: {
		status: 'SETUP_REQUIRED',
		hasGoogleAccount: false,
		hasDriveReadonlyScope: false,
		hasRefreshToken: false,
		hasUsableAccessToken: false,
		googleAccountRowId: null,
		backupRootFolderId: null,
		backupRootFolderName: null
	} as Record<string, unknown>,
	get: vi.fn(),
	setRoot: vi.fn()
}));

vi.mock('$env/dynamic/public', () => ({ env: webEnvMock }));
vi.mock('$lib/auth/client', () => ({ authClient: authClientMock }));
vi.mock('$lib/services/googlePicker', () => ({
	pickDriveFolder: publishMock.pickFolder,
	pickDriveFile: publishMock.pickFile
}));
vi.mock('$lib/api/driveBackup', () => ({
	getDriveBackupStatus: statusMock.get,
	getPublishArchiveSimfile: archiveMock.get,
	setDriveBackupRoot: statusMock.setRoot,
	createDrivePickerToken: publishMock.createToken,
	setDrivePublishFolder: publishMock.setFolder,
	DrivePublishStatus: {
		FolderInvalid: 'FOLDER_INVALID',
		FolderRequired: 'FOLDER_REQUIRED',
		PermissionRequired: 'PERMISSION_REQUIRED',
		Ready: 'READY',
		ReconnectRequired: 'RECONNECT_REQUIRED',
		SetupRequired: 'SETUP_REQUIRED',
		Unavailable: 'UNAVAILABLE'
	},
	DriveBackupStatusValue: {
		Ready: 'READY',
		ReconnectRequired: 'RECONNECT_REQUIRED',
		RootInvalid: 'ROOT_INVALID',
		RootRequired: 'ROOT_REQUIRED',
		SetupRequired: 'SETUP_REQUIRED',
		Unavailable: 'UNAVAILABLE'
	}
}));
vi.mock('@lucide/svelte');

import AccountPage from './+page.svelte';

/** A GraphQL failure shaped like graphql-request's ClientError. */
const graphQlError = (code: string) =>
	Object.assign(new Error('GraphQL request failed'), {
		response: { errors: [{ message: code, extensions: { code } }] }
	});

const makeData = (
	user: App.PageData['user'] = { id: 'user-1', email: 'owner@example.com' }
): { data: App.PageData } => ({
	data: {
		session: null,
		user
	}
});

describe('/app/account page', () => {
	const originalLocation = window.location;

	beforeEach(() => {
		vi.clearAllMocks();
		sessionStorage.clear();
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'true';
		webEnvMock.PUBLIC_GOOGLE_PICKER_API_KEY = 'picker-key';
		webEnvMock.PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER = '1234';
		publishMock.createToken.mockResolvedValue('picker-token');
		statusMock.info = {
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false,
			googleAccountRowId: null,
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		statusMock.get.mockImplementation(async () => statusMock.info);
		statusMock.setRoot.mockResolvedValue(statusMock.info);
		pageMock.url = new URL('http://localhost/app/account');
		authClientMock.listAccounts.mockResolvedValue({ data: [], error: null });
		authClientMock.linkSocial.mockResolvedValue({ data: {}, error: null });
		Object.defineProperty(window, 'location', {
			value: { origin: 'http://localhost' },
			writable: true,
			configurable: true
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		Object.defineProperty(window, 'location', {
			value: originalLocation,
			writable: true,
			configurable: true
		});
	});

	it('loads and displays account email plus unconnected Google state', async () => {
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(authClientMock.listAccounts).toHaveBeenCalledOnce();
			expect(screen.getByText('owner@example.com')).toBeInTheDocument();
			expect(screen.getByText('Google is not connected')).toBeInTheDocument();
			expect(
				screen.getByRole('button', { name: 'Enable Drive backup access' })
			).toBeInTheDocument();
		});
	});

	it('shows verified Drive access from the server status query, not account-row existence', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [{ providerId: 'google', accountId: 'google-user-id' }],
			error: null
		});
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};

		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Drive backup access is enabled')).toBeInTheDocument();
		});
		expect(
			screen.getByRole('button', { name: 'Reconnect Drive backup access' })
		).toBeInTheDocument();
	});

	it('starts explicit Google linking with success and error callback paths', async () => {
		render(AccountPage, { props: makeData() });

		const button = await screen.findByRole('button', { name: 'Enable Drive backup access' });
		await fireEvent.click(button);

		await vi.waitFor(() => {
			expect(authClientMock.linkSocial).toHaveBeenCalledWith({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly'],
				additionalParams: { prompt: 'consent' },
				loginHint: 'owner@example.com',
				callbackURL: 'http://localhost/app/account?linked=google',
				errorCallbackURL: 'http://localhost/app/account'
			});
		});
	});

	it('shows sanitized explicit-link configuration errors', async () => {
		authClientMock.linkSocial.mockResolvedValueOnce({
			data: null,
			error: { message: 'LINKING_NOT_ALLOWED' }
		});
		render(AccountPage, { props: makeData() });

		await fireEvent.click(
			await screen.findByRole('button', { name: 'Enable Drive backup access' })
		);

		await vi.waitFor(() => {
			expect(
				screen.getByText(
					'Google account linking is not enabled for this Drumery environment.'
				)
			).toBeInTheDocument();
		});
	});

	it('shows the explicit-link conflict copy for a Better Auth callback error', async () => {
		pageMock.url = new URL(
			'http://localhost/app/account?error=account_already_linked_to_different_user'
		);
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(
					'That Google account is already connected to another Drumery account.'
				)
			).toBeInTheDocument();
		});
	});

	it('sanitizes a cancelled linking failure and resets loading', async () => {
		authClientMock.linkSocial.mockResolvedValueOnce({
			data: null,
			error: { message: 'access_denied' }
		});
		render(AccountPage, { props: makeData() });

		const button = await screen.findByRole('button', { name: 'Enable Drive backup access' });
		await fireEvent.click(button);

		await vi.waitFor(() => {
			expect(authClientMock.linkSocial).toHaveBeenCalledWith({
				provider: 'google',
				scopes: ['https://www.googleapis.com/auth/drive.readonly'],
				additionalParams: { prompt: 'consent' },
				loginHint: 'owner@example.com',
				callbackURL: 'http://localhost/app/account?linked=google',
				errorCallbackURL: 'http://localhost/app/account'
			});
			expect(
				screen.getByText('Google authentication failed. Please try again.')
			).toBeInTheDocument();
			expect(button).not.toBeDisabled();
		});
	});

	it('shows a fallback when Better Auth account loading fails', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: null,
			error: { message: 'network failure' }
		});
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText('Unable to load linked account providers.')
			).toBeInTheDocument();
			expect(screen.getByText('Google is not connected')).toBeInTheDocument();
		});
	});

	it('shows callback success only after the server status query verifies the grant', async () => {
		// Grant changed during the round trip (pre-redirect fingerprint
		// had neither scope nor refresh; the verified status has both).
		sessionStorage.setItem(
			'dtx-drive-consent-fingerprint',
			JSON.stringify({
				rowId: 'google-row-1',
				hasDriveReadonlyScope: false,
				hasRefreshToken: false,
				hasUsableAccessToken: false
			})
		);
		pageMock.url = new URL(
			'http://localhost/app/account?linked=google&driveAccountId=google-row-1'
		);
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Drive backup access is enabled.')).toBeInTheDocument();
			expect(screen.getByText('Drive backup access is enabled')).toBeInTheDocument();
		});
		expect(statusMock.get).toHaveBeenCalled();
	});

	it('replaces the URL after mount to strip callback parameters', async () => {
		pageMock.url = new URL(
			'http://localhost/app/account?linked=google&driveAccountId=google-row-1'
		);
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => expect(replaceStateMock).toHaveBeenCalledOnce());
		const [cleanUrl, options] = replaceStateMock.mock.calls[0];
		expect(options).toEqual({});
		expect((cleanUrl as URL).searchParams.has('linked')).toBe(false);
		expect((cleanUrl as URL).searchParams.has('driveAccountId')).toBe(false);
	});

	it('does not replace the URL when unmounted before the deferred tick', async () => {
		pageMock.url = new URL(
			'http://localhost/app/account?linked=google&driveAccountId=google-row-1'
		);
		const { unmount } = render(AccountPage, { props: makeData() });
		unmount();
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(replaceStateMock).not.toHaveBeenCalled();
	});

	it('keeps the user in reconnect state after callback when the Drive scope is missing', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		statusMock.info = {
			status: 'RECONNECT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: false,
			hasRefreshToken: true,
			hasUsableAccessToken: false
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		expect(
			screen.getByRole('button', { name: 'Enable Drive backup access' })
		).toBeInTheDocument();
	});

	it('keeps the user in reconnect state after callback when the refresh token is missing', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		statusMock.info = {
			status: 'RECONNECT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: false,
			hasUsableAccessToken: false
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
	});

	it('stays in setup state after callback when the status query reports a wrong/missing account', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		statusMock.info = {
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Google is not connected')).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		// No hint/fingerprint: unattributed status only, never a
		// callback-attributed "not ready" verdict.
		expect(screen.queryByText(/Drive backup access is not ready/)).not.toBeInTheDocument();
	});

	it('identity-only callback shows unattributed status without a not-ready verdict', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		statusMock.info = {
			status: 'RECONNECT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: false,
			hasRefreshToken: true,
			hasUsableAccessToken: false
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText(/Drive backup access is not ready/)).not.toBeInTheDocument();
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
	});

	it('pre-existing grant on the hinted row is not attributed to this callback', async () => {
		// Fingerprint identical to the post-callback grant: this callback
		// granted nothing new, so no success banner — only the status.
		sessionStorage.setItem(
			'dtx-drive-consent-fingerprint',
			JSON.stringify({
				rowId: 'row-a',
				hasDriveReadonlyScope: true,
				hasRefreshToken: true,
				hasUsableAccessToken: true
			})
		);
		pageMock.url = new URL('http://localhost/app/account?linked=google&driveAccountId=row-a');
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [{ id: 'row-a', accountId: 'subject-a', providerId: 'google' }],
			error: null
		});
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-a',
			backupRootFolderId: 'root-a',
			backupRootFolderName: 'A Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Backup root: A Root')).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		// Fingerprint is one-time: consumed by the callback load.
		expect(sessionStorage.getItem('dtx-drive-consent-fingerprint')).toBeNull();
	});

	it('stays in reconnect state after a denied callback even when a previous grant validates ready', async () => {
		pageMock.url = new URL('http://localhost/app/account?error=access_denied');
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled')).not.toBeInTheDocument();
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		expect(
			screen.getByText('Google authentication failed. Please try again.')
		).toBeInTheDocument();
		// The status query still re-verifies server-side before settling state.
		expect(statusMock.get).toHaveBeenCalled();
	});

	it('selecting another account after a denied callback clears the reconnect lockout', async () => {
		pageMock.url = new URL('http://localhost/app/account?error=access_denied');
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [
				{ id: 'row-a', accountId: 'subject-a', providerId: 'google' },
				{ id: 'row-b', accountId: 'subject-b', providerId: 'google' }
			],
			error: null
		});
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-a',
			backupRootFolderId: 'root-a',
			backupRootFolderName: 'A Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		const select = await screen.findByLabelText('Google account for Drive backup');
		await fireEvent.change(select, { target: { value: 'row-b' } });

		await vi.waitFor(() => {
			expect(screen.getByText('Drive backup access is enabled')).toBeInTheDocument();
			expect(
				screen.queryByText(/Google is connected, but Drive backup access needs reconnect/)
			).not.toBeInTheDocument();
		});
	});

	it('shows callback success when only the usable access token flipped', async () => {
		// Reconnecting a revoked grant: scope/refresh presence unchanged,
		// only hasUsableAccessToken flips false -> true.
		sessionStorage.setItem(
			'dtx-drive-consent-fingerprint',
			JSON.stringify({
				rowId: 'google-row-1',
				hasDriveReadonlyScope: true,
				hasRefreshToken: true,
				hasUsableAccessToken: false
			})
		);
		pageMock.url = new URL(
			'http://localhost/app/account?linked=google&driveAccountId=google-row-1'
		);
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Drive backup access is enabled.')).toBeInTheDocument();
		});
	});

	it('stays in reconnect state after a wrong-account callback even when a previous grant validates ready', async () => {
		pageMock.url = new URL(
			'http://localhost/app/account?error=account_already_linked_to_different_user'
		);
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(
					'That Google account is already connected to another Drumery account.'
				)
			).toBeInTheDocument();
		});
		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled')).not.toBeInTheDocument();
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
	});

	it('error takes precedence over linked when both params are present (combined callback)', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google&error=access_denied');
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		expect(screen.queryByText('Drive backup access is enabled')).not.toBeInTheDocument();
		expect(
			screen.getByText('Google authentication failed. Please try again.')
		).toBeInTheDocument();
	});

	it('treats linked plus access_denied as failed when error_description is empty', async () => {
		pageMock.url = new URL(
			'http://localhost/app/account?linked=google&error_description=&error=access_denied'
		);
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText(/Google is connected, but Drive backup access needs reconnect/)
			).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		expect(screen.queryByText('Drive backup access is enabled')).not.toBeInTheDocument();
		expect(
			screen.getByText('Google authentication failed. Please try again.')
		).toBeInTheDocument();
	});

	it('offers root selection after a live grant and saves the chosen folder', async () => {
		statusMock.info = {
			status: 'ROOT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		statusMock.setRoot.mockResolvedValueOnce({
			...statusMock.info,
			status: 'READY',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		});
		render(AccountPage, { props: makeData() });

		const input = await screen.findByLabelText('Backup root folder ID or URL');
		await fireEvent.input(input, {
			target: { value: 'https://drive.google.com/drive/folders/root-1' }
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Save backup root' }));

		await vi.waitFor(() => {
			expect(statusMock.setRoot).toHaveBeenCalledWith(
				'google-row-1',
				'https://drive.google.com/drive/folders/root-1'
			);
			expect(screen.getByText('Drive backup root saved.')).toBeInTheDocument();
			expect(screen.getByText('Backup root: Backup Root')).toBeInTheDocument();
		});
	});

	it('falls back to the linked accounts list row id when status carries none (reconnected replacement)', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			// `id` is the database row id the API selects by; `accountId`
			// is the provider subject and must NOT be accepted as a row id.
			data: [
				{
					id: 'google-row-from-list',
					accountId: 'provider-subject-from-list',
					providerId: 'google'
				}
			],
			error: null
		});
		statusMock.info = {
			status: 'ROOT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: null,
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		statusMock.setRoot.mockResolvedValueOnce({
			...statusMock.info,
			status: 'READY',
			googleAccountRowId: 'google-row-from-list',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		});
		render(AccountPage, { props: makeData() });

		const input = await screen.findByLabelText('Backup root folder ID or URL');
		await fireEvent.input(input, { target: { value: 'root-1' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save backup root' }));

		await vi.waitFor(() => {
			expect(statusMock.setRoot).toHaveBeenCalledWith('google-row-from-list', 'root-1');
			expect(screen.getByText('Drive backup root saved.')).toBeInTheDocument();
		});
	});

	it('multi-row owner selects the granted replacement account and saves a root', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [
				{
					id: 'row-a-noscope',
					accountId: 'provider-subject-a',
					providerId: 'google'
				},
				{
					id: 'row-b-good',
					accountId: 'provider-subject-b',
					providerId: 'google'
				}
			],
			error: null
		});
		const noScopeInfo = {
			status: 'RECONNECT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: false,
			hasRefreshToken: true,
			hasUsableAccessToken: false,
			googleAccountRowId: 'row-a-noscope',
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		const grantedInfo = {
			...noScopeInfo,
			status: 'ROOT_REQUIRED',
			hasDriveReadonlyScope: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-b-good'
		};
		// Default (no explicit account) resolves to the first, ungranted
		// row; selecting the second row drives an explicit-account query.
		statusMock.get.mockImplementation(async (accountId?: string) =>
			accountId === 'row-b-good' ? grantedInfo : noScopeInfo
		);
		statusMock.setRoot.mockResolvedValueOnce({
			...grantedInfo,
			status: 'READY',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root'
		});
		render(AccountPage, { props: makeData() });

		const select = await screen.findByLabelText('Google account for Drive backup');
		await vi.waitFor(() => {
			expect(screen.getByText(/needs reconnect/)).toBeInTheDocument();
		});
		await fireEvent.change(select, { target: { value: 'row-b-good' } });

		const input = await screen.findByLabelText('Backup root folder ID or URL');
		await vi.waitFor(() => {
			expect(statusMock.get).toHaveBeenCalledWith('row-b-good');
		});
		await fireEvent.input(input, { target: { value: 'root-1' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save backup root' }));

		await vi.waitFor(() => {
			expect(statusMock.setRoot).toHaveBeenCalledWith('row-b-good', 'root-1');
			expect(screen.getByText('Drive backup root saved.')).toBeInTheDocument();
		});
	});

	it('discards a stale status response when account selections complete out of order', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [
				{ id: 'row-a-noscope', accountId: 'provider-subject-a', providerId: 'google' },
				{ id: 'row-b-good', accountId: 'provider-subject-b', providerId: 'google' }
			],
			error: null
		});
		const staleInfo = {
			status: 'RECONNECT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: false,
			hasRefreshToken: true,
			hasUsableAccessToken: false,
			googleAccountRowId: 'row-a-noscope',
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		const grantedInfo = {
			...staleInfo,
			status: 'ROOT_REQUIRED',
			hasDriveReadonlyScope: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-b-good'
		};
		// The first (default-account) request is slow; the second
		// (explicit row-b) request resolves immediately.
		let resolveFirst: (info: typeof staleInfo) => void = () => {};
		const firstResponse = new Promise<typeof staleInfo>((resolve) => {
			resolveFirst = resolve;
		});
		statusMock.get.mockImplementation((accountId?: string) =>
			accountId === 'row-b-good' ? Promise.resolve(grantedInfo) : firstResponse
		);
		render(AccountPage, { props: makeData() });

		const select = await screen.findByLabelText('Google account for Drive backup');
		await fireEvent.change(select, { target: { value: 'row-b-good' } });

		// The fast second response wins and shows row-b's root form.
		await screen.findByLabelText('Backup root folder ID or URL');
		expect(screen.getByText(/choose your backup root folder/)).toBeInTheDocument();

		// The slow first response now lands — it must be discarded, not
		// overwrite row-b's status with row-a's reconnect state.
		resolveFirst(staleInfo);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await vi.waitFor(() => {
			expect(statusMock.get).toHaveBeenCalledTimes(2);
		});
		expect(screen.getByText(/choose your backup root folder/)).toBeInTheDocument();
		expect(screen.getByLabelText('Backup root folder ID or URL')).toBeInTheDocument();
		expect(screen.queryByText(/needs reconnect/)).not.toBeInTheDocument();
	});

	it('shows a generic error when saving the backup root fails validation', async () => {
		statusMock.info = {
			status: 'ROOT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		statusMock.setRoot.mockRejectedValueOnce(new Error('BAD_USER_INPUT'));
		render(AccountPage, { props: makeData() });

		const input = await screen.findByLabelText('Backup root folder ID or URL');
		await fireEvent.input(input, { target: { value: 'no-such-folder' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save backup root' }));

		await vi.waitFor(() => {
			expect(screen.getByText(/backup root could not be saved/)).toBeInTheDocument();
		});
	});

	it('does not expose Drive consent when the environment gate is off', async () => {
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'false';
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText('Drive backup access is not enabled in this environment.')
			).toBeInTheDocument();
		});
		// The Google link status stays visible with the gate off.
		expect(screen.getByText('Google is not connected')).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Enable Drive backup access' })
		).not.toBeInTheDocument();
		expect(statusMock.get).not.toHaveBeenCalled();
		expect(screen.queryByText('Archive publishing')).not.toBeInTheDocument();
		// Identity-only linking stays available with the gate off.
		expect(screen.getByRole('button', { name: 'Connect Google' })).toBeInTheDocument();
	});

	it('shows Google as connected with the Drive gate off when a Google account is linked', async () => {
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'false';
		authClientMock.listAccounts.mockResolvedValue({
			data: [{ id: 'google-row-1', providerId: 'google', accountId: 'google-user-id' }],
			error: null
		});
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Google is connected')).toBeInTheDocument();
		});
		expect(
			screen.getByText('Drive backup access is not enabled in this environment.')
		).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Connect Google' })).not.toBeInTheDocument();
	});

	it('Connect Google requests no Drive scope, prompt, or login hint (gate off)', async () => {
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'false';
		render(AccountPage, { props: makeData() });

		await fireEvent.click(await screen.findByRole('button', { name: 'Connect Google' }));

		await vi.waitFor(() => {
			expect(authClientMock.linkSocial).toHaveBeenCalledWith({
				provider: 'google',
				callbackURL: 'http://localhost/app/account?linked=google',
				errorCallbackURL: 'http://localhost/app/account'
			});
		});
	});

	it('shows both Connect Google and Enable while gated on with no Google account', async () => {
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByRole('button', { name: 'Connect Google' })).toBeInTheDocument();
			expect(
				screen.getByRole('button', { name: 'Enable Drive backup access' })
			).toBeInTheDocument();
		});

		await fireEvent.click(screen.getByRole('button', { name: 'Connect Google' }));
		await vi.waitFor(() => {
			expect(authClientMock.linkSocial).toHaveBeenCalledWith({
				provider: 'google',
				callbackURL: 'http://localhost/app/account?linked=google',
				errorCallbackURL: 'http://localhost/app/account'
			});
		});
	});

	it('Enable carries the selected row id as a callback hint', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [
				{ id: 'row-a', accountId: 'subject-a', providerId: 'google' },
				{ id: 'row-b', accountId: 'subject-b', providerId: 'google' }
			],
			error: null
		});
		statusMock.info = {
			status: 'ROOT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-b',
			backupRootFolderId: null,
			backupRootFolderName: null
		};
		render(AccountPage, { props: makeData() });

		const select = await screen.findByLabelText('Google account for Drive backup');
		await fireEvent.change(select, { target: { value: 'row-b' } });
		await fireEvent.click(
			await screen.findByRole('button', { name: 'Reconnect Drive backup access' })
		);

		await vi.waitFor(() => {
			expect(authClientMock.linkSocial).toHaveBeenCalledWith(
				expect.objectContaining({
					callbackURL: 'http://localhost/app/account?linked=google&driveAccountId=row-b'
				})
			);
		});
		// Pre-redirect fingerprint for the hinted row was stored.
		expect(
			JSON.parse(sessionStorage.getItem('dtx-drive-consent-fingerprint') ?? 'null')
		).toEqual({
			rowId: 'row-b',
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
		});
	});

	it('callback hint B with A granted shows no false success', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google&driveAccountId=row-b');
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [
				{ id: 'row-a', accountId: 'subject-a', providerId: 'google' },
				{ id: 'row-b', accountId: 'subject-b', providerId: 'google' }
			],
			error: null
		});
		// Server (mocked) returns account A's ready grant, not hinted B's.
		statusMock.get.mockResolvedValue({
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-a',
			backupRootFolderId: 'root-a',
			backupRootFolderName: 'A Root'
		});
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText(/Drive backup access is not ready/)).toBeInTheDocument();
		});
		expect(statusMock.get).toHaveBeenCalledWith('row-b');
		expect(screen.queryByText('Drive backup access is enabled.')).not.toBeInTheDocument();
		expect(screen.queryByText('Backup root: A Root')).not.toBeInTheDocument();
	});

	it('callback hint matching the verified row shows attributed success', async () => {
		sessionStorage.setItem(
			'dtx-drive-consent-fingerprint',
			JSON.stringify({
				rowId: 'row-a',
				hasDriveReadonlyScope: false,
				hasRefreshToken: false
			})
		);
		pageMock.url = new URL('http://localhost/app/account?linked=google&driveAccountId=row-a');
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [{ id: 'row-a', accountId: 'subject-a', providerId: 'google' }],
			error: null
		});
		statusMock.info = {
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-a',
			backupRootFolderId: 'root-a',
			backupRootFolderName: 'A Root'
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Drive backup access is enabled.')).toBeInTheDocument();
		});
		expect(statusMock.get).toHaveBeenCalledWith('row-a');
	});

	it('discards a root-save result when the account selection switches mid-save', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [
				{ id: 'row-a', accountId: 'subject-a', providerId: 'google' },
				{ id: 'row-b', accountId: 'subject-b', providerId: 'google' }
			],
			error: null
		});
		const infoFor = (rowId: string) => ({
			status: 'ROOT_REQUIRED',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: rowId,
			backupRootFolderId: null,
			backupRootFolderName: null
		});
		statusMock.get.mockImplementation(async (accountId?: string) =>
			accountId === 'row-b' ? infoFor('row-b') : infoFor('row-a')
		);
		let resolveSave: (info: ReturnType<typeof infoFor>) => void = () => {};
		statusMock.setRoot.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveSave = resolve;
				})
		);
		render(AccountPage, { props: makeData() });

		const input = await screen.findByLabelText('Backup root folder ID or URL');
		await fireEvent.input(input, { target: { value: 'root-a' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Save backup root' }));
		await vi.waitFor(() => expect(statusMock.setRoot).toHaveBeenCalledWith('row-a', 'root-a'));

		// Switch selection while A's save is in flight, then let it land.
		const select = await screen.findByLabelText('Google account for Drive backup');
		await fireEvent.change(select, { target: { value: 'row-b' } });
		resolveSave({
			...infoFor('row-a'),
			status: 'READY',
			backupRootFolderId: 'root-a',
			backupRootFolderName: 'A Root'
		} as never);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// A's result is discarded: no success banner, no A root under B.
		await vi.waitFor(() => {
			expect(screen.getByText(/choose your backup root folder/)).toBeInTheDocument();
		});
		expect(screen.queryByText('Drive backup root saved.')).not.toBeInTheDocument();
		expect(screen.queryByText('Backup root: A Root')).not.toBeInTheDocument();
	});

	it('identity callback restores the connected message while the gate is off', async () => {
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'false';
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Google account connected.')).toBeInTheDocument();
		});
	});

	describe('archive publishing', () => {
		const bothScopes = [
			'https://www.googleapis.com/auth/drive.readonly',
			'https://www.googleapis.com/auth/drive.file'
		];

		const publisher = (overrides: Record<string, unknown> = {}) => ({
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'google-row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'Backup Root',
			hasDriveFileScope: true,
			publishFolderId: null,
			publishFolderName: null,
			publishStatus: 'FOLDER_REQUIRED',
			...overrides
		});

		const expectConsentForBothScopes = () =>
			vi.waitFor(() => {
				expect(authClientMock.linkSocial).toHaveBeenCalledWith(
					expect.objectContaining({
						scopes: bothScopes,
						additionalParams: { prompt: 'consent' }
					})
				);
			});

		beforeEach(() => {
			authClientMock.listAccounts.mockResolvedValue({
				data: [{ id: 'google-row-1', providerId: 'google', accountId: 'subject-1' }],
				error: null
			});
		});

		it('asks for both scopes when publishing permission is needed', async () => {
			statusMock.info = publisher({
				hasDriveFileScope: false,
				publishStatus: 'PERMISSION_REQUIRED'
			});
			render(AccountPage, { props: makeData() });

			await fireEvent.click(await screen.findByRole('button', { name: 'Enable publishing' }));

			expect(screen.getByText(/Publishing permission needed/)).toBeInTheDocument();
			// Backup linking stays usable without the publishing scope.
			expect(screen.getByText('Drive backup access is enabled')).toBeInTheDocument();
			await expectConsentForBothScopes();
		});

		it.each([
			['drive.file is stored', { hasDriveFileScope: true }],
			['a destination is saved', { hasDriveFileScope: false, publishFolderId: 'pub-1' }]
		])('reconnects with both scopes when %s', async (_name, overrides) => {
			statusMock.info = publisher({
				status: 'RECONNECT_REQUIRED',
				publishStatus: 'RECONNECT_REQUIRED',
				...overrides
			});
			render(AccountPage, { props: makeData() });

			await fireEvent.click(
				await screen.findByRole('button', { name: 'Reconnect Drive backup access' })
			);

			await expectConsentForBothScopes();
		});

		it('offers a publishing reconnect that asks for both scopes', async () => {
			statusMock.info = publisher({
				status: 'RECONNECT_REQUIRED',
				hasDriveFileScope: false,
				publishStatus: 'RECONNECT_REQUIRED'
			});
			render(AccountPage, { props: makeData() });

			await fireEvent.click(
				await screen.findByRole('button', { name: 'Reconnect publishing access' })
			);

			await expectConsentForBothScopes();
		});

		it('disables Reconnect while Drive access is still being checked', async () => {
			let finishCheck: (info: unknown) => void = () => {};
			statusMock.get.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishCheck = resolve;
					})
			);
			render(AccountPage, { props: makeData() });

			const reconnect = await screen.findByRole('button', {
				name: 'Reconnect Drive backup access'
			});
			expect(screen.getByText('Checking Drive backup access...')).toBeInTheDocument();
			expect(reconnect).toBeDisabled();

			finishCheck(publisher({ hasDriveFileScope: true }));
			await vi.waitFor(() => {
				expect(reconnect).toBeEnabled();
			});
		});

		it('requests both scopes when the status request fails', async () => {
			statusMock.get.mockRejectedValueOnce(new Error('Drive status unavailable'));
			render(AccountPage, { props: makeData() });

			const reconnect = await screen.findByRole('button', {
				name: 'Reconnect Drive backup access'
			});
			await vi.waitFor(() => {
				expect(reconnect).toBeEnabled();
			});
			await fireEvent.click(reconnect);

			await expectConsentForBothScopes();
		});

		it('keeps the readonly-only request for a verified backup with no publishing grant or destination', async () => {
			statusMock.info = publisher({ hasDriveFileScope: false, publishFolderId: null });
			render(AccountPage, { props: makeData() });

			const reconnect = await screen.findByRole('button', {
				name: 'Reconnect Drive backup access'
			});
			await vi.waitFor(() => {
				expect(reconnect).toBeEnabled();
			});
			await fireEvent.click(reconnect);

			await vi.waitFor(() => {
				expect(authClientMock.linkSocial).toHaveBeenCalledWith(
					expect.objectContaining({
						scopes: ['https://www.googleapis.com/auth/drive.readonly']
					})
				);
			});
		});

		it('saves the folder chosen in Picker and shows the destination', async () => {
			statusMock.info = publisher();
			publishMock.pickFolder.mockResolvedValue('pub-1');
			publishMock.setFolder.mockResolvedValue(
				publisher({
					publishFolderId: 'pub-1',
					publishFolderName: 'Public ZIPs',
					publishStatus: 'READY'
				})
			);
			render(AccountPage, { props: makeData() });

			await fireEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));

			await vi.waitFor(() => {
				expect(screen.getByText('Publish folder: Public ZIPs')).toBeInTheDocument();
			});
			expect(screen.getByText('Publish folder saved.')).toBeInTheDocument();
			expect(publishMock.createToken).toHaveBeenCalledWith('google-row-1');
			expect(publishMock.pickFolder).toHaveBeenCalledWith({
				accessToken: 'picker-token',
				apiKey: 'picker-key',
				appId: '1234'
			});
			expect(publishMock.setFolder).toHaveBeenCalledWith('google-row-1', 'pub-1');
		});

		it('keeps the saved destination when Picker is cancelled', async () => {
			statusMock.info = publisher({
				publishFolderId: 'pub-1',
				publishFolderName: 'Public ZIPs',
				publishStatus: 'READY'
			});
			publishMock.pickFolder.mockResolvedValue(null);
			render(AccountPage, { props: makeData() });

			await fireEvent.click(await screen.findByRole('button', { name: 'Change folder' }));

			await vi.waitFor(() => expect(publishMock.pickFolder).toHaveBeenCalled());
			expect(publishMock.setFolder).not.toHaveBeenCalled();
			expect(screen.getByText('Publish folder: Public ZIPs')).toBeInTheDocument();
		});

		it('explains the folder requirements when the choice is rejected', async () => {
			statusMock.info = publisher({
				publishFolderId: 'pub-old',
				publishStatus: 'FOLDER_INVALID'
			});
			publishMock.pickFolder.mockResolvedValue('private-folder');
			publishMock.setFolder.mockRejectedValue(graphQlError('BAD_USER_INPUT'));
			render(AccountPage, { props: makeData() });

			await fireEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));

			await vi.waitFor(() => {
				expect(screen.getByRole('alert')).toHaveTextContent(
					/publish folder could not be saved.*Anyone with the link/
				);
			});
			await vi.waitFor(() => expect(statusMock.get).toHaveBeenCalledTimes(2));
		});

		it('asks to try again and reloads the status when the save fails otherwise', async () => {
			statusMock.info = publisher();
			publishMock.pickFolder.mockResolvedValue('pub-1');
			publishMock.setFolder.mockRejectedValue(graphQlError('CONFLICT'));
			render(AccountPage, { props: makeData() });

			await fireEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));

			await vi.waitFor(() => {
				expect(screen.getByRole('alert')).toHaveTextContent(
					'The publish folder could not be saved. Please try again.'
				);
			});
			expect(screen.getByRole('alert')).not.toHaveTextContent('Anyone with the link');
			await vi.waitFor(() => expect(statusMock.get).toHaveBeenCalledTimes(2));
		});

		it('keeps the backup root save disabled while a folder is being chosen', async () => {
			statusMock.info = publisher();
			let closePicker: (folderId: string | null) => void = () => {};
			publishMock.pickFolder.mockImplementation(
				() =>
					new Promise<string | null>((resolve) => {
						closePicker = resolve;
					})
			);
			render(AccountPage, { props: makeData() });

			await fireEvent.input(await screen.findByLabelText('Backup root folder ID or URL'), {
				target: { value: 'root-2' }
			});
			await fireEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));
			await vi.waitFor(() => expect(publishMock.pickFolder).toHaveBeenCalled());

			const save = screen.getByRole('button', { name: 'Save backup root' });
			expect(save).toBeDisabled();
			await fireEvent.click(save);
			expect(statusMock.setRoot).not.toHaveBeenCalled();

			closePicker(null);
			await vi.waitFor(() => expect(save).toBeEnabled());
		});

		it('keeps folder choice disabled while the backup root is being saved', async () => {
			statusMock.info = publisher();
			let finishSave: (info: unknown) => void = () => {};
			statusMock.setRoot.mockImplementation(
				() =>
					new Promise((resolve) => {
						finishSave = resolve;
					})
			);
			render(AccountPage, { props: makeData() });

			await fireEvent.input(await screen.findByLabelText('Backup root folder ID or URL'), {
				target: { value: 'root-2' }
			});
			await fireEvent.click(screen.getByRole('button', { name: 'Save backup root' }));
			await vi.waitFor(() =>
				expect(statusMock.setRoot).toHaveBeenCalledWith('google-row-1', 'root-2')
			);

			const choose = screen.getByRole('button', { name: 'Choose folder' });
			expect(choose).toBeDisabled();
			await fireEvent.click(choose);
			expect(publishMock.createToken).not.toHaveBeenCalled();

			finishSave(publisher());
			await vi.waitFor(() => expect(choose).toBeEnabled());
		});

		it('rechecks the status when Picker cannot be opened', async () => {
			statusMock.info = publisher();
			publishMock.createToken.mockRejectedValue(new Error('RECONNECT_REQUIRED'));
			render(AccountPage, { props: makeData() });

			await fireEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));

			await vi.waitFor(() => expect(statusMock.get).toHaveBeenCalledTimes(2));
			expect(screen.getByRole('alert')).toHaveTextContent(/could not be opened/);
			expect(publishMock.pickFolder).not.toHaveBeenCalled();
		});

		it.each(['PUBLIC_GOOGLE_PICKER_API_KEY', 'PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER'] as const)(
			'reports folder selection as unavailable without %s',
			async (name) => {
				webEnvMock[name] = '';
				statusMock.info = publisher();
				render(AccountPage, { props: makeData() });

				await vi.waitFor(() => {
					expect(
						screen.getByText('Folder selection is not available in this environment.')
					).toBeInTheDocument();
				});
				expect(
					screen.queryByRole('button', { name: 'Choose folder' })
				).not.toBeInTheDocument();
			}
		);

		describe('authorizing an existing ZIP', () => {
			const linkedZip = { id: '7', title: 'Song Seven', archiveFileId: 'zip-7' };
			const readyPublisher = () =>
				publisher({
					publishFolderId: 'pub-1',
					publishFolderName: 'Public ZIPs',
					publishStatus: 'READY'
				});

			beforeEach(() => {
				pageMock.url = new URL('http://localhost/app/account?authorizeArchive=7');
				statusMock.info = readyPublisher();
				archiveMock.get.mockResolvedValue(linkedZip);
			});

			it('reads the song named by the link and asks Picker for that one file', async () => {
				publishMock.pickFile.mockResolvedValue('zip-7');
				render(AccountPage, { props: makeData() });

				await fireEvent.click(await screen.findByRole('button', { name: 'Choose ZIP' }));

				await vi.waitFor(() => expect(publishMock.pickFile).toHaveBeenCalled());
				expect(archiveMock.get).toHaveBeenCalledWith('7');
				expect(publishMock.createToken).toHaveBeenCalledWith('google-row-1');
				expect(publishMock.pickFile).toHaveBeenCalledWith({
					accessToken: 'picker-token',
					apiKey: 'picker-key',
					appId: '1234',
					fileId: 'zip-7'
				});
				expect(
					await screen.findByText(/ZIP authorized\. Publish the song again/)
				).toBeInTheDocument();
			});

			it('does not report success for a file other than the one named', async () => {
				publishMock.pickFile.mockResolvedValue('other-file');
				render(AccountPage, { props: makeData() });

				await fireEvent.click(await screen.findByRole('button', { name: 'Choose ZIP' }));

				await vi.waitFor(() => {
					expect(screen.getByRole('alert')).toHaveTextContent(
						'Choose the ZIP named on this page.'
					);
				});
				expect(screen.queryByText(/ZIP authorized/)).not.toBeInTheDocument();
			});

			it('does nothing when Picker is cancelled', async () => {
				publishMock.pickFile.mockResolvedValue(null);
				render(AccountPage, { props: makeData() });

				await fireEvent.click(await screen.findByRole('button', { name: 'Choose ZIP' }));

				await vi.waitFor(() => expect(publishMock.pickFile).toHaveBeenCalled());
				expect(screen.queryByRole('alert')).not.toBeInTheDocument();
				expect(screen.queryByText(/ZIP authorized/)).not.toBeInTheDocument();
			});

			it('rechecks the status when Picker cannot be opened', async () => {
				publishMock.createToken.mockRejectedValue(new Error('RECONNECT_REQUIRED'));
				render(AccountPage, { props: makeData() });

				await fireEvent.click(await screen.findByRole('button', { name: 'Choose ZIP' }));

				await vi.waitFor(() => expect(statusMock.get).toHaveBeenCalledTimes(2));
				expect(screen.getByRole('alert')).toHaveTextContent(
					'Google Drive file selection could not be opened.'
				);
				expect(publishMock.pickFile).not.toHaveBeenCalled();
			});

			it.each([
				'PUBLIC_GOOGLE_PICKER_API_KEY',
				'PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER'
			] as const)('reports file selection as unavailable without %s', async (name) => {
				webEnvMock[name] = '';
				render(AccountPage, { props: makeData() });

				await vi.waitFor(() => {
					expect(
						screen.getByText('File selection is not available in this environment.')
					).toBeInTheDocument();
				});
				expect(
					screen.queryByRole('button', { name: 'Choose ZIP' })
				).not.toBeInTheDocument();
			});

			it('says the song was not found when it is not in the account', async () => {
				archiveMock.get.mockResolvedValue(null);
				render(AccountPage, { props: makeData() });

				expect(
					await screen.findByText('This song was not found in your account.')
				).toBeInTheDocument();
				expect(
					screen.queryByText('Could not load this song. Please try again.')
				).not.toBeInTheDocument();
				expect(
					screen.queryByRole('button', { name: 'Choose ZIP' })
				).not.toBeInTheDocument();
				expect(publishMock.pickFile).not.toHaveBeenCalled();
			});

			it('offers Try again instead of "not found" when the song cannot be loaded', async () => {
				archiveMock.get.mockRejectedValue(new Error('FORBIDDEN'));
				render(AccountPage, { props: makeData() });

				expect(
					await screen.findByText('Could not load this song. Please try again.')
				).toBeInTheDocument();
				expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
				expect(
					screen.queryByText('This song was not found in your account.')
				).not.toBeInTheDocument();
				expect(
					screen.queryByRole('button', { name: 'Choose ZIP' })
				).not.toBeInTheDocument();
				expect(publishMock.pickFile).not.toHaveBeenCalled();
			});

			it('loads the song again when Try again is pressed and then offers the ZIP', async () => {
				archiveMock.get.mockRejectedValueOnce(new Error('FORBIDDEN'));
				render(AccountPage, { props: makeData() });

				await fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

				expect(
					await screen.findByRole('button', { name: 'Choose ZIP' })
				).toBeInTheDocument();
				expect(archiveMock.get).toHaveBeenCalledTimes(2);
				expect(archiveMock.get).toHaveBeenLastCalledWith('7');
				expect(
					screen.queryByText('Could not load this song. Please try again.')
				).not.toBeInTheDocument();
			});

			it('keeps folder change and the backup root save disabled while the ZIP is being chosen', async () => {
				let closePicker: (fileId: string | null) => void = () => {};
				publishMock.pickFile.mockImplementation(
					() =>
						new Promise<string | null>((resolve) => {
							closePicker = resolve;
						})
				);
				render(AccountPage, { props: makeData() });

				await fireEvent.input(
					await screen.findByLabelText('Backup root folder ID or URL'),
					{
						target: { value: 'root-2' }
					}
				);
				await fireEvent.click(await screen.findByRole('button', { name: 'Choose ZIP' }));
				await vi.waitFor(() => expect(publishMock.pickFile).toHaveBeenCalled());

				const save = screen.getByRole('button', { name: 'Save backup root' });
				const changeFolder = screen.getByRole('button', { name: 'Change folder' });
				expect(save).toBeDisabled();
				expect(changeFolder).toBeDisabled();
				await fireEvent.click(save);
				await fireEvent.click(changeFolder);
				expect(statusMock.setRoot).not.toHaveBeenCalled();
				expect(publishMock.pickFolder).not.toHaveBeenCalled();

				closePicker(null);
				await vi.waitFor(() => expect(save).toBeEnabled());
				expect(changeFolder).toBeEnabled();
			});

			it('says a publish folder is still needed once the ZIP is authorized', async () => {
				statusMock.info = publisher({
					publishFolderId: null,
					publishStatus: 'FOLDER_REQUIRED'
				});
				publishMock.pickFile.mockResolvedValue('zip-7');
				render(AccountPage, { props: makeData() });

				await fireEvent.click(await screen.findByRole('button', { name: 'Choose ZIP' }));

				expect(
					await screen.findByText(
						'ZIP authorized. Choose a publish folder, then publish the song again from the desktop app.'
					)
				).toBeInTheDocument();
			});

			it('shows that the song is loading directly under the authorization heading', async () => {
				let finishLoad: (song: unknown) => void = () => {};
				archiveMock.get.mockImplementationOnce(
					() =>
						new Promise((resolve) => {
							finishLoad = resolve;
						})
				);
				render(AccountPage, { props: makeData() });

				const loading = await screen.findByText('Loading song…');
				expect(
					screen.getByRole('heading', { name: "Authorize a song's ZIP" })
						.nextElementSibling
				).toBe(loading);

				finishLoad(linkedZip);
				expect(
					await screen.findByRole('button', { name: 'Choose ZIP' })
				).toBeInTheDocument();
				expect(screen.queryByText('Loading song…')).not.toBeInTheDocument();
			});

			it('keeps the song link through the Google consent round trip', async () => {
				statusMock.info = publisher({ publishStatus: 'PERMISSION_REQUIRED' });
				render(AccountPage, { props: makeData() });

				await fireEvent.click(
					await screen.findByRole('button', { name: 'Enable publishing' })
				);

				await vi.waitFor(() => {
					expect(authClientMock.linkSocial).toHaveBeenCalledWith(
						expect.objectContaining({
							callbackURL:
								'http://localhost/app/account?linked=google&driveAccountId=google-row-1&authorizeArchive=7'
						})
					);
				});
			});

			it('says there is no linked ZIP when the song has none', async () => {
				archiveMock.get.mockResolvedValue({ ...linkedZip, archiveFileId: null });
				render(AccountPage, { props: makeData() });

				expect(
					await screen.findByText('This song has no linked ZIP to authorize.')
				).toBeInTheDocument();
				expect(
					screen.queryByRole('button', { name: 'Choose ZIP' })
				).not.toBeInTheDocument();
			});

			it('ignores a link whose song ID is not a number', async () => {
				pageMock.url = new URL('http://localhost/app/account?authorizeArchive=../7');
				render(AccountPage, { props: makeData() });

				await screen.findByText('Publish folder: Public ZIPs');
				expect(archiveMock.get).not.toHaveBeenCalled();
				expect(screen.queryByText("Authorize a song's ZIP")).not.toBeInTheDocument();
			});

			it('shows no authorization step without the link', async () => {
				pageMock.url = new URL('http://localhost/app/account');
				render(AccountPage, { props: makeData() });

				await screen.findByText('Publish folder: Public ZIPs');
				expect(archiveMock.get).not.toHaveBeenCalled();
				expect(
					screen.queryByRole('button', { name: 'Choose ZIP' })
				).not.toBeInTheDocument();
			});
		});
	});
});
