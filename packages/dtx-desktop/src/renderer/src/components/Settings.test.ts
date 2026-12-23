import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';
import { authStore } from '../stores/authStore';

vi.mock('@lucide/svelte');

const mockDesktopHost = vi.hoisted(() => ({
	openAccountDriveSettings: vi.fn()
}));

vi.mock('../services/desktopHost', () => ({
	desktopHost: mockDesktopHost
}));

import SettingsComponent from './Settings.svelte';

describe('Settings', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockDesktopHost.openAccountDriveSettings.mockResolvedValue(undefined);
		authStore.setUser({ id: 'user-id', email: 'user@example.com' });
	});

	afterEach(() => {
		cleanup();
	});

	it('renders Settings header', () => {
		render(SettingsComponent);
		expect(screen.getByText('Settings')).toBeInTheDocument();
	});

	it('does not render the Drive setup link while Drumery is signed out', () => {
		authStore.logout();
		render(SettingsComponent);
		expect(
			screen.queryByRole('button', { name: 'Open Drive backup setup' })
		).not.toBeInTheDocument();
	});

	it('opens the web Google Drive setup when the link is clicked', async () => {
		render(SettingsComponent);
		await fireEvent.click(screen.getByRole('button', { name: 'Open Drive backup setup' }));
		expect(mockDesktopHost.openAccountDriveSettings).toHaveBeenCalledOnce();
	});

	it('shows no other settings controls', () => {
		render(SettingsComponent);
		expect(screen.getAllByRole('button')).toHaveLength(1);
	});
});
