<script lang="ts">
	import { authStore } from '../../stores/authStore';
	import { workspaceStore } from '../../stores/workspaceStore';
	import { preferencesStore } from '../../stores/preferencesStore';
	import { authService } from '../../services/authService';
	import { simFileService } from '../../services/simFileService';
	import { Music, LogOut, User, RefreshCw, Search, PanelRight } from '@lucide/svelte';

	interface Props {
		onOpenPalette: () => void;
	}
	let { onOpenPalette }: Props = $props();

	const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
	let isClearing = $state(false);
	const isListSection = $derived(
		$workspaceStore.activeSection === 'library' || $workspaceStore.activeSection === 'cloud'
	);

	const handleLogout = async () => {
		await authService.logout();
	};
	const handleClearCache = async () => {
		isClearing = true;
		try {
			simFileService.clearCache();
			localStorage.removeItem('song_templates');
		} finally {
			setTimeout(() => (isClearing = false), 1000);
		}
	};
	const handleToggleDetail = () => preferencesStore.toggleDetail();
	const handleLogin = () => authService.login();
</script>

<header class="border-hairline bg-surface-1 flex h-14 shrink-0 items-center gap-3 border-b px-4">
	<div class="flex items-center gap-2">
		<Music size={18} class="text-magenta" />
		<span class="font-display text-hi text-sm font-bold tracking-[0.18em]">DRUMERY</span>
	</div>

	<button
		class="border-hairline bg-surface-2 text-base-text hover:border-cyan flex h-9 max-w-md min-w-0 flex-1 items-center gap-2 rounded-lg border px-3 text-[13px] transition-colors md:ml-4"
		onclick={onOpenPalette}
		aria-label="Open command palette"
	>
		<Search size={16} class="shrink-0" />
		<span class="truncate">Search songs or run a command</span>
		<kbd
			class="font-mono-alt border-hairline bg-surface-1 ml-auto shrink-0 rounded border px-1.5 py-0.5 text-xs"
		>
			{shortcut}
		</kbd>
	</button>

	<div class="ml-auto flex shrink-0 items-center gap-2">
		{#if isListSection}
			<button
				class="bg-surface-2 hover:bg-surface-3 hover:text-hi flex size-9 items-center justify-center rounded-lg transition-colors"
				class:text-cyan={$preferencesStore.detailPaneVisible}
				onclick={handleToggleDetail}
				aria-label="Toggle details panel"
				title={$preferencesStore.detailPaneVisible
					? 'Hide details panel'
					: 'Show details panel'}
				aria-pressed={$preferencesStore.detailPaneVisible}
				disabled={!$preferencesStore.loaded}
			>
				<PanelRight size={17} />
			</button>
		{/if}
		<!-- isLoading marks an auth transition (e.g. a logout whose native
		     logoutSession() is still settling); keep the Login entry point hidden so
		     a new device flow cannot race the in-flight native logout. -->
		{#if $authStore.isAuthenticated}
			<div class="mr-1 hidden max-w-44 text-right leading-tight md:block">
				<p class="text-hi truncate text-[13px] font-medium">
					{$authStore.user?.name || 'User'}
				</p>
				<p
					class="font-mono-alt text-base-text truncate text-xs"
					title={$authStore.user?.email}
				>
					{$authStore.user?.email}
				</p>
			</div>
			<button
				class="bg-surface-2 text-cyan hover:bg-surface-3 flex h-9 items-center gap-1.5 rounded-lg px-3 text-xs transition-colors"
				onclick={handleClearCache}
				disabled={isClearing}
				aria-label="Clear cache"
				title="Clear cache"
			>
				<RefreshCw size={16} class={isClearing ? 'animate-spin' : ''} />
				<span class="hidden lg:inline">{isClearing ? 'Clearing…' : 'Clear Cache'}</span>
			</button>
			<button
				class="bg-surface-2 text-base-text hover:text-red hover:bg-surface-3 flex h-9 items-center gap-1.5 rounded-lg px-3 text-xs transition-colors"
				onclick={handleLogout}
				aria-label="Logout"
				title="Logout"
			>
				<LogOut size={16} /> <span class="hidden lg:inline">Logout</span>
			</button>
		{:else if !$authStore.isLoginVisible && !$authStore.isLoading}
			<button
				class="bg-magenta flex h-9 items-center gap-2 rounded-lg px-4 text-[13px] font-semibold text-[#16001a] transition-colors hover:bg-pink-400"
				onclick={handleLogin}
				aria-label="Login to access cloud features"
			>
				<User size={14} /> Login
			</button>
		{/if}
	</div>
</header>
