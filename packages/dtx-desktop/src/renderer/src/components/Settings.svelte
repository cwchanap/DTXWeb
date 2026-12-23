<script lang="ts">
	import { Settings as SettingsIcon } from '@lucide/svelte';
	import { _ } from 'svelte-i18n';
	import { authStore } from '../stores/authStore';
	import { desktopHost } from '../services/desktopHost';

	const openDriveSetup = (): void => {
		void desktopHost.openAccountDriveSettings().catch((error) => {
			console.warn('Failed to open Drive backup settings:', error);
		});
	};
</script>

<div class="flex h-full min-w-0 flex-1 flex-col">
	<!-- Header -->
	<div
		class="border-hairline bg-surface-1 flex items-center justify-between gap-2 border-b p-6 pb-4"
	>
		<div class="flex items-center gap-2">
			<SettingsIcon size={20} class="text-dim" />
			<h2 class="font-display text-hi text-xl font-semibold">Settings</h2>
		</div>
	</div>

	<!-- Content -->
	<div class="flex-1 overflow-auto p-6">
		<div class="mx-auto max-w-2xl space-y-6">
			{#if $authStore.isAuthenticated}
				<section class="bg-surface-1 space-y-3 rounded-lg p-6 shadow-sm">
					<h3 class="font-display text-hi text-lg font-semibold">
						{$_('googleDrive.backup.title')}
					</h3>
					<button
						class="bg-magenta rounded-lg px-3 py-2 text-sm disabled:opacity-50"
						onclick={openDriveSetup}
					>
						{$_('googleDrive.backup.openSettings')}
					</button>
				</section>
			{/if}
		</div>
	</div>
</div>
