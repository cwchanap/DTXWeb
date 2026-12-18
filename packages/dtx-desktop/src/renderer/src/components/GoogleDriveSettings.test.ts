import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import en from '../lib/i18n/locales/en.json';
import jp from '../lib/i18n/locales/jp.json';

let messages: Record<string, unknown> = en;
const resolve = (key: string, params?: { values?: Record<string, unknown> }): string => {
	const message = key.split('.').reduce<unknown>((value, part) => {
		return value && typeof value === 'object'
			? (value as Record<string, unknown>)[part]
			: undefined;
	}, messages) as string;
	return message.replace(/\{(\w+)\}/g, (_, name: string) =>
		String(params?.values?.[name] ?? `{${name}}`)
	);
};

vi.mock('svelte-i18n', () => ({
	_: {
		subscribe: (callback: (translate: typeof resolve) => void) => {
			callback(resolve);
			return () => {};
		}
	}
}));

const mockService = vi.hoisted(() => ({
	refreshConnection: vi.fn(),
	connectAndChooseFolder: vi.fn(),
	changeFolder: vi.fn(),
	recheckSharing: vi.fn(),
	disconnect: vi.fn()
}));

vi.mock('../services/googleDriveService', () => ({ googleDriveService: mockService }));

const mockDesktopHost = vi.hoisted(() => ({
	getDriveBackupStatus: vi.fn(),
	openAccountDriveSettings: vi.fn()
}));
vi.mock('../services/desktopHost', () => ({ desktopHost: mockDesktopHost }));

import GoogleDriveSettings from './GoogleDriveSettings.svelte';
import { googleDriveStore } from '../stores/googleDriveStore';
import { authStore } from '../stores/authStore';

describe('GoogleDriveSettings', () => {
	beforeEach(() => {
		messages = en;
		vi.clearAllMocks();
		googleDriveStore.reset();
		authStore.setUser({ id: 'user-id', email: 'user@example.com' });
		mockService.refreshConnection.mockResolvedValue(null);
		mockDesktopHost.getDriveBackupStatus.mockResolvedValue({
			status: 'SETUP_REQUIRED',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false,
			googleAccountRowId: null,
			backupRootFolderId: null,
			backupRootFolderName: null
		});
		mockDesktopHost.openAccountDriveSettings.mockResolvedValue(undefined);
	});

	afterEach(() => cleanup());

	it('hides all Drive settings while Drumery is unauthenticated', () => {
		authStore.logout();
		render(GoogleDriveSettings);
		expect(screen.queryByText('Google Drive uploads')).not.toBeInTheDocument();
		expect(screen.queryByRole('button')).not.toBeInTheDocument();
	});

	it('renders the disconnected connection action through the English locale', () => {
		render(GoogleDriveSettings);
		expect(screen.getByRole('button', { name: 'Connect Google Drive' })).toBeInTheDocument();
		expect(screen.queryByText('googleDrive.connect')).not.toBeInTheDocument();
	});

	it('renders private-folder and cross-installation warnings through the Japanese locale', () => {
		messages = jp;
		googleDriveStore.setConnection({
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' },
			requiresPublicSharing: true,
			sharingCheckUnavailable: true
		});

		render(GoogleDriveSettings);
		expect(screen.getByText('フォルダーを変更')).toBeInTheDocument();
		expect(screen.getByText(/Exports/)).toBeInTheDocument();
		expect(screen.queryByText('googleDrive.warning.privateSharing')).not.toBeInTheDocument();
		expect(screen.getByText(/同意画面/)).toBeInTheDocument();
		expect(screen.getByText(/置き換えられるのは/)).toBeInTheDocument();
	});

	it('keeps refreshed cached state unverified and displays verification only after a validated recheck', () => {
		const connection = {
			connected: true,
			folder: { id: 'folder-id', name: 'Exports' }
		};
		googleDriveStore.setConnection(connection, 'refresh');
		render(GoogleDriveSettings);
		expect(screen.getByRole('button', { name: 'Re-check sharing' })).toBeInTheDocument();
		expect(
			screen.queryByText('The selected folder is verified for public download links.')
		).not.toBeInTheDocument();
		cleanup();

		googleDriveStore.setConnection(connection, 'recheck-sharing');
		render(GoogleDriveSettings);
		expect(
			screen.getByText('The selected folder is verified for public download links.')
		).toBeInTheDocument();
		expect(screen.queryByText(/@/)).not.toBeInTheDocument();
	});

	it('keeps revocation uncertainty through remount refresh and clears it after reconnecting', () => {
		const generation = googleDriveStore.captureGeneration();
		googleDriveStore.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: true,
			revocationConfirmed: false
		});
		googleDriveStore.setConnection({ connected: false }, 'refresh');
		render(GoogleDriveSettings);
		expect(
			screen.getByText(
				'Google Account access may still need to be removed from Google Account settings.'
			)
		).toBeInTheDocument();
		cleanup();

		googleDriveStore.setConnection({ connected: true }, 'connect');
		render(GoogleDriveSettings);
		expect(
			screen.queryByText('Google Account access may still need to be removed')
		).not.toBeInTheDocument();
	});

	it('keeps consent and existing-file guidance visible for a connected private folder', () => {
		googleDriveStore.setConnection(
			{
				connected: true,
				folder: { id: 'folder-id', name: 'Exports' },
				requiresPublicSharing: true
			},
			'recheck-sharing'
		);
		render(GoogleDriveSettings);
		expect(
			screen.getByText(
				'Changing the folder opens Google Drive consent again and does not move existing linked files.'
			)
		).toBeInTheDocument();
		expect(
			screen.getByText(/An existing linked file can be replaced only/)
		).toBeInTheDocument();
	});

	it('renders a sanitized connection failure and keeps Connect available', () => {
		const generation = googleDriveStore.captureGeneration();
		googleDriveStore.setErrorIfCurrent(generation, 'CREDENTIAL_STORE');

		render(GoogleDriveSettings);

		expect(
			screen.getByText(resolve('googleDrive.connectionError.CREDENTIAL_STORE'))
		).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Connect Google Drive' })).toBeInTheDocument();
	});

	it('renders connection-specific copy for codes shared with upload errors', () => {
		const generation = googleDriveStore.captureGeneration();
		googleDriveStore.setErrorIfCurrent(generation, 'UPLOAD_IN_PROGRESS');

		render(GoogleDriveSettings);

		expect(
			screen.getByText(resolve('googleDrive.connectionError.UPLOAD_IN_PROGRESS'))
		).toBeInTheDocument();
		expect(
			screen.queryByText(resolve('googleDrive.error.UPLOAD_IN_PROGRESS'))
		).not.toBeInTheDocument();
		cleanup();

		const second = googleDriveStore.captureGeneration();
		googleDriveStore.setErrorIfCurrent(second, 'CANCELED');
		render(GoogleDriveSettings);
		expect(
			screen.getByText(resolve('googleDrive.connectionError.CANCELED'))
		).toBeInTheDocument();
		expect(screen.queryByText(resolve('googleDrive.error.CANCELED'))).not.toBeInTheDocument();
	});

	it('offers refresh instead of a connect flow when the credential store is unavailable', () => {
		googleDriveStore.setConnection({ connected: false, credentialStoreUnavailable: true });
		render(GoogleDriveSettings);
		expect(screen.getByRole('button', { name: 'Refresh connection' })).toBeInTheDocument();
		expect(
			screen.queryByRole('button', { name: 'Connect Google Drive' })
		).not.toBeInTheDocument();
	});

	it('keeps a retryable disconnect warning after a partial cleanup failure survives refresh', async () => {
		const generation = googleDriveStore.captureGeneration();
		googleDriveStore.setDisconnectIfCurrent(generation, {
			connection: { connected: false },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'CREDENTIAL_STORE'
		});
		// A refresh applies a fresh summary and clears the generic error
		// slot, but the partial-cleanup warning must remain retryable.
		googleDriveStore.setConnection({ connected: false }, 'refresh');
		render(GoogleDriveSettings);

		// error and partialDisconnectError held the same code: it renders
		// exactly once, through the dedicated warning slot.
		const warnings = screen.getAllByText(
			resolve('googleDrive.connectionError.CREDENTIAL_STORE')
		);
		expect(warnings).toHaveLength(1);
		const disconnectButtons = screen.getAllByRole('button', {
			name: 'Disconnect Google Drive'
		});
		expect(disconnectButtons).toHaveLength(1);
		await fireEvent.click(disconnectButtons[0]);
		expect(mockService.disconnect).toHaveBeenCalledOnce();
	});

	it('does not duplicate the disconnect action while a connection is still active', () => {
		const generation = googleDriveStore.captureGeneration();
		googleDriveStore.setDisconnectIfCurrent(generation, {
			connection: { connected: true, folder: { id: 'f', name: 'Exports' } },
			revocationUnconfirmed: false,
			revocationConfirmed: true,
			localErrorCode: 'LOCAL_STATE'
		});
		render(GoogleDriveSettings);

		// The connected branch already offers Disconnect; the partial
		// warning must not add a second one.
		expect(screen.getAllByRole('button', { name: 'Disconnect Google Drive' })).toHaveLength(1);
		expect(
			screen.getByText(resolve('googleDrive.connectionError.LOCAL_STATE'))
		).toBeInTheDocument();
	});
});

describe('GoogleDriveSettings – Drive backup setup', () => {
	beforeEach(() => {
		messages = en;
		vi.clearAllMocks();
		googleDriveStore.reset();
		authStore.setUser({ id: 'user-id', email: 'user@example.com' });
		mockService.refreshConnection.mockResolvedValue(null);
	});

	it('shows READY status with the root name, separate from the legacy publisher', async () => {
		mockDesktopHost.getDriveBackupStatus.mockResolvedValue({
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'My Backups'
		});
		render(GoogleDriveSettings);
		expect(await screen.findByText('Drive backup is ready.')).toBeInTheDocument();
		expect(screen.getByText(/Backup root: My Backups/)).toBeInTheDocument();
		// Legacy publisher actions remain untouched.
		expect(screen.getByRole('button', { name: 'Connect Google Drive' })).toBeInTheDocument();
	});

	it('discards a backup status response that resolves after an account switch', async () => {
		let resolveStatus!: (value: unknown) => void;
		mockDesktopHost.getDriveBackupStatus.mockReturnValue(
			new Promise((resolve) => {
				resolveStatus = resolve;
			})
		);
		render(GoogleDriveSettings);
		await waitFor(() => expect(mockDesktopHost.getDriveBackupStatus).toHaveBeenCalledTimes(1));

		authStore.setUser({ id: 'user-2', email: 'two@example.com' });
		resolveStatus({
			status: 'READY',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true,
			googleAccountRowId: 'row-1',
			backupRootFolderId: 'root-1',
			backupRootFolderName: 'My Backups'
		});

		// The stale response must not render under the new account.
		await waitFor(() => {
			expect(screen.queryByText('Drive backup is ready.')).not.toBeInTheDocument();
		});
	});

	it('opens web setup through the native helper and refreshes status on focus return, not on launch', async () => {
		mockDesktopHost.getDriveBackupStatus
			.mockResolvedValueOnce({
				status: 'SETUP_REQUIRED',
				hasGoogleAccount: false,
				hasDriveReadonlyScope: false,
				hasRefreshToken: false,
				hasUsableAccessToken: false,
				googleAccountRowId: null,
				backupRootFolderId: null,
				backupRootFolderName: null
			})
			.mockResolvedValue({
				status: 'READY',
				hasGoogleAccount: true,
				hasDriveReadonlyScope: true,
				hasRefreshToken: true,
				hasUsableAccessToken: true,
				googleAccountRowId: 'row-1',
				backupRootFolderId: 'root-1',
				backupRootFolderName: 'My Backups'
			});
		render(GoogleDriveSettings);
		expect(await screen.findByText('Drive backup is not set up yet.')).toBeInTheDocument();
		await fireEvent.click(screen.getByRole('button', { name: 'Open Drive backup setup' }));
		expect(mockDesktopHost.openAccountDriveSettings).toHaveBeenCalledOnce();
		// The native open resolves on browser launch, before setup: no
		// refresh yet — the status stays at the pre-setup value.
		expect(mockDesktopHost.getDriveBackupStatus).toHaveBeenCalledTimes(1);
		window.dispatchEvent(new Event('focus'));
		await waitFor(() => {
			expect(screen.getByText('Drive backup is ready.')).toBeInTheDocument();
		});
		// Consumed once: a later focus does not refresh again.
		window.dispatchEvent(new Event('focus'));
		expect(mockDesktopHost.getDriveBackupStatus).toHaveBeenCalledTimes(2);
	});
});
