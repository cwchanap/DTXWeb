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

vi.mock('$app/navigation', () => ({
	replaceState: vi.fn()
}));

const webEnvMock = vi.hoisted(() => ({
	PUBLIC_DTX_API_URL: 'http://localhost:8787',
	PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED: 'true'
}));

const probeMock = vi.hoisted(() => ({
	body: {
		status: 'setup-required',
		hasGoogleAccount: false,
		hasDriveReadonlyScope: false,
		hasRefreshToken: false,
		hasUsableAccessToken: false
	} as Record<string, unknown>,
	fetch: vi.fn()
}));

vi.mock('$env/dynamic/public', () => ({ env: webEnvMock }));
vi.mock('$lib/auth/client', () => ({ authClient: authClientMock }));
vi.mock('@lucide/svelte');

import AccountPage from './+page.svelte';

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
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'true';
		probeMock.body = {
			status: 'setup-required',
			hasGoogleAccount: false,
			hasDriveReadonlyScope: false,
			hasRefreshToken: false,
			hasUsableAccessToken: false
		};
		probeMock.fetch.mockImplementation(async () => Response.json(probeMock.body));
		vi.stubGlobal('fetch', probeMock.fetch);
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
		vi.unstubAllGlobals();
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

	it('shows verified Drive access from the server probe, not account-row existence', async () => {
		authClientMock.listAccounts.mockResolvedValueOnce({
			data: [{ providerId: 'google', accountId: 'google-user-id' }],
			error: null
		});
		probeMock.body = {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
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

	it('shows callback success only after the server probe verifies the grant', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		probeMock.body = {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
		};
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(screen.getByText('Drive backup access is enabled.')).toBeInTheDocument();
			expect(screen.getByText('Drive backup access is enabled')).toBeInTheDocument();
		});
		expect(probeMock.fetch).toHaveBeenCalledWith(
			'http://localhost:8787/drive-backup/probe',
			expect.objectContaining({ credentials: 'include' })
		);
	});

	it('keeps the user in reconnect state after callback when the Drive scope is missing', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		probeMock.body = {
			status: 'reconnect-required',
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
		probeMock.body = {
			status: 'reconnect-required',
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

	it('stays in setup state after callback when the probe reports a wrong/missing account', async () => {
		pageMock.url = new URL('http://localhost/app/account?linked=google');
		probeMock.body = {
			status: 'setup-required',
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
		expect(screen.getByText(/Drive backup access is not ready/)).toBeInTheDocument();
	});

	it('stays in reconnect state after a denied callback even when a previous grant probes ready', async () => {
		pageMock.url = new URL('http://localhost/app/account?error=access_denied');
		probeMock.body = {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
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
		// The probe still re-verifies server-side before settling state.
		expect(probeMock.fetch).toHaveBeenCalled();
	});

	it('stays in reconnect state after a wrong-account callback even when a previous grant probes ready', async () => {
		pageMock.url = new URL(
			'http://localhost/app/account?error=account_already_linked_to_different_user'
		);
		probeMock.body = {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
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
		probeMock.body = {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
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
		probeMock.body = {
			status: 'ready',
			hasGoogleAccount: true,
			hasDriveReadonlyScope: true,
			hasRefreshToken: true,
			hasUsableAccessToken: true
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

	it('does not expose Drive consent when the environment gate is off', async () => {
		webEnvMock.PUBLIC_DRIVE_BACKUP_CONSENT_ENABLED = 'false';
		render(AccountPage, { props: makeData() });

		await vi.waitFor(() => {
			expect(
				screen.getByText('Drive backup access is not enabled in this environment.')
			).toBeInTheDocument();
		});
		expect(
			screen.queryByRole('button', { name: 'Enable Drive backup access' })
		).not.toBeInTheDocument();
		expect(probeMock.fetch).not.toHaveBeenCalled();
	});
});
