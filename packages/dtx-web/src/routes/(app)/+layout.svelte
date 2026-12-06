<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import type { Snippet } from 'svelte';
	import {
		ChevronLeft,
		ChevronRight,
		CircleCheck,
		LogOut,
		EighthNotes,
		SquarePen,
		User
	} from '@lucide/svelte';
	import { authClient } from '$lib/auth/client';

	interface Props {
		children?: Snippet;
	}

	let { children }: Props = $props();

	let isSidebarCollapsed = $state(false);
	let logoutError = $state('');

	const toggleSidebar = (): void => {
		isSidebarCollapsed = !isSidebarCollapsed;
	};

	const logout = async (): Promise<void> => {
		logoutError = '';
		try {
			const { error } = await authClient.signOut();
			if (error) {
				logoutError = 'Logout failed. Please try again.';
				return;
			}
			window.location.assign('/login');
		} catch (caughtError) {
			console.error('Logout failed:', caughtError);
			logoutError = 'Logout failed. Please try again.';
		}
	};

	const navigateToProfile = (): void => {
		goto(resolve('/app/account'));
	};
</script>

<div
	class="relative flex min-h-screen overflow-hidden"
	style="background: var(--music-bg-primary);"
>
	<!-- Background gradient overlay -->
	<div
		class="pointer-events-none absolute inset-0 bg-gradient-to-br from-slate-900 via-purple-900/20 to-slate-900"
	></div>

	<!-- Animated background elements -->
	<div class="pointer-events-none absolute inset-0 opacity-10">
		<div
			class="absolute top-20 left-10 h-24 w-24 animate-pulse rounded-full bg-gradient-to-br from-purple-500 to-pink-500 blur-xl"
		></div>
		<div
			class="absolute right-20 bottom-40 h-32 w-32 animate-pulse rounded-full bg-gradient-to-br from-cyan-500 to-blue-500 blur-2xl"
			style="animation-delay: 2s;"
		></div>
	</div>

	<!-- Sidebar -->
	<aside
		class={`music-sidebar relative z-10 text-white transition-all duration-300 ${isSidebarCollapsed ? 'collapsed-sidebar' : 'expanded-sidebar'}`}
	>
		<div class="p-6">
			<div class="mb-8 flex items-center justify-between">
				{#if !isSidebarCollapsed}
					<div class="flex items-center space-x-3">
						<h2
							class="bg-gradient-to-r from-purple-400 to-cyan-400 bg-clip-text text-xl font-bold text-transparent"
						>
							Drumery
						</h2>
						<div class="music-bars scale-75">
							<div class="music-bar" style="height: 6px;"></div>
							<div class="music-bar" style="height: 12px;"></div>
							<div class="music-bar" style="height: 8px;"></div>
							<div class="music-bar" style="height: 16px;"></div>
							<div class="music-bar" style="height: 4px;"></div>
						</div>
					</div>
				{/if}
				<button
					onclick={toggleSidebar}
					aria-label="Toggle sidebar"
					aria-expanded={!isSidebarCollapsed}
					class="rounded-lg p-2 text-purple-300 transition-colors hover:bg-purple-600/20 hover:text-purple-200"
				>
					{#if isSidebarCollapsed}
						<ChevronRight class="h-5 w-5" />
					{:else}
						<ChevronLeft class="h-5 w-5" />
					{/if}
				</button>
			</div>

			{#if !isSidebarCollapsed}
				<nav class="space-y-3">
					<a
						href={resolve('/app/chart')}
						class="group flex items-center rounded-lg px-4 py-3 text-slate-300 transition-all duration-200 hover:bg-purple-600/20 hover:text-purple-300"
					>
						<EighthNotes
							class="mr-3 h-5 w-5 transition-transform group-hover:scale-110"
						/>
						My Charts
					</a>
					<a
						href={resolve('/app/score')}
						class="group flex items-center rounded-lg px-4 py-3 text-slate-300 transition-all duration-200 hover:bg-cyan-600/20 hover:text-cyan-300"
					>
						<CircleCheck
							class="mr-3 h-5 w-5 transition-transform group-hover:scale-110"
						/>
						Scores
					</a>
					<a
						href={resolve('/editor')}
						class="group flex items-center rounded-lg px-4 py-3 text-slate-300 transition-all duration-200 hover:bg-amber-600/20 hover:text-amber-300"
					>
						<SquarePen
							class="mr-3 h-5 w-5 transition-transform group-hover:scale-110"
						/>
						Editor
					</a>
				</nav>
			{:else}
				<nav class="space-y-3">
					<a
						href={resolve('/app/chart')}
						class="flex justify-center rounded-lg p-3 text-slate-300 transition-all duration-200 hover:bg-purple-600/20 hover:text-purple-300"
						title="My Charts"
						aria-label="My Charts"
					>
						<EighthNotes class="h-5 w-5" />
					</a>
					<a
						href={resolve('/app/score')}
						class="flex justify-center rounded-lg p-3 text-slate-300 transition-all duration-200 hover:bg-cyan-600/20 hover:text-cyan-300"
						title="Scores"
						aria-label="Scores"
					>
						<CircleCheck class="h-5 w-5" />
					</a>
					<a
						href={resolve('/editor')}
						class="flex justify-center rounded-lg p-3 text-slate-300 transition-all duration-200 hover:bg-amber-600/20 hover:text-amber-300"
						title="Editor"
						aria-label="Editor"
					>
						<SquarePen class="h-5 w-5" />
					</a>
				</nav>
			{/if}
		</div>
	</aside>

	<!-- Main Content -->
	<div class="relative z-10 flex flex-1 flex-col">
		<!-- Top Navigation Bar -->
		<header class="music-nav border-b border-purple-500/20">
			<div class="flex items-center justify-between px-6 py-4">
				<div class="flex items-center space-x-4">
					<h1
						class="bg-gradient-to-r from-purple-400 to-cyan-400 bg-clip-text text-2xl font-bold text-transparent"
					>
						Dashboard
					</h1>
				</div>
				<nav class="flex items-center space-x-6">
					<button
						onclick={navigateToProfile}
						class="flex items-center space-x-2 rounded-lg px-4 py-2 text-slate-300 transition-all duration-200 hover:bg-purple-600/20 hover:text-purple-300"
					>
						<User class="h-4 w-4" />
						<span>Profile</span>
					</button>
					{#if logoutError}
						<span class="text-sm text-red-300" role="alert">{logoutError}</span>
					{/if}
					<button
						onclick={logout}
						class="flex items-center space-x-2 rounded-lg px-4 py-2 text-slate-300 transition-all duration-200 hover:bg-red-600/20 hover:text-red-300"
					>
						<LogOut class="h-4 w-4" />
						<span>Logout</span>
					</button>
				</nav>
			</div>
		</header>

		<!-- Main Page Content -->
		<main class="flex-1 bg-gradient-to-br from-slate-900/50 to-purple-900/10 p-6">
			{@render children?.()}
		</main>
	</div>
</div>

<style>
	.collapsed-sidebar {
		width: 5rem;
	}
	.expanded-sidebar {
		width: 18rem;
	}
</style>
