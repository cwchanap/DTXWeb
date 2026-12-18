<script lang="ts">
	import { simFileStore } from '../stores/simFileStore';
	import { simFileService } from '../services/simFileService';
	import { workspaceStore, linkedSongs } from '../stores/workspaceStore';
	import { RefreshCw, Music, Calendar, User, Link, Search, X } from '@lucide/svelte';
	import { Pagination } from '@skeletonlabs/skeleton-svelte';
	import { formatLevel } from '@dtx/common';
	import { formatPublishDate } from '../lib/publishDate';

	let simFileState = $derived($simFileStore);
	let searchInput: HTMLInputElement;
	let list: HTMLDivElement;

	// Pagination state
	let currentPage = $state(1);
	let pageSize = $state(10);

	// Search state
	let searchQuery = $state('');

	// Filter simFiles based on search query
	const filteredSimFiles = $derived.by(() => {
		if (!searchQuery.trim()) return simFileState.userSimFiles;

		const searchTerm = searchQuery.trim().toLowerCase();
		return simFileState.userSimFiles.filter(
			(simFile) =>
				simFile.title.toLowerCase().includes(searchTerm) ||
				simFile.artist.toLowerCase().includes(searchTerm)
		);
	});

	// Calculate paginated data using filtered results
	let paginatedSimFiles = $derived(sliceData(filteredSimFiles, currentPage, pageSize));
	const totalPages = $derived(Math.max(1, Math.ceil(filteredSimFiles.length / pageSize)));

	// Function to slice data for current page
	function sliceData<T>(data: T[], page: number, size: number): T[] {
		const start = (page - 1) * size;
		const end = start + size;
		return data.slice(start, end);
	}

	// Handle page changes
	function handlePageChange(event: { page: number }) {
		currentPage = event.page;
		list.scrollTop = 0;
	}

	// Handle page size changes
	function handlePageSizeChange(event: { pageSize: number }) {
		pageSize = event.pageSize;
		currentPage = 1;
		list.scrollTop = 0;
	}

	function changeSearch(query: string) {
		searchQuery = query;
		currentPage = 1;
		list.scrollTop = 0;
	}

	function clearSearch() {
		changeSearch('');
		searchInput.focus();
	}

	$effect(() => {
		if (currentPage > totalPages) currentPage = totalPages;
	});

	// Function to refresh simFile data
	async function refreshSimFiles() {
		try {
			simFileStore.setLoading(true);
			const result = await simFileService.refreshUserSimFiles();

			// A response superseded by logout/refresh/owner switch belongs to
			// the previous scope: never commit it. The service's stale flag
			// covers invalidation before resolution; isCurrent() revalidates
			// in the microtask gap between resolution and this commit. Only
			// release the loading state when no newer fetch still owns it.
			if (result.stale || result.isCurrent?.() === false) {
				if (!simFileService.hasPendingFetch()) {
					simFileStore.setLoading(false);
				}
				return;
			}

			if (result.error) {
				simFileStore.setError(result.error);
			} else {
				simFileStore.setUserSimFiles(result.data, result.fromCache);
			}
		} catch (error) {
			console.error('Failed to refresh simFiles:', error);
			simFileStore.setError(
				error instanceof Error ? error.message : 'Failed to refresh simFiles'
			);
		}
	}
</script>

<div class="bg-surface-1 flex h-full min-w-0 flex-col">
	<div
		class="border-hairline flex flex-wrap items-center justify-between gap-2 border-b px-5 py-4"
	>
		<h2 class="font-display text-hi text-xl font-semibold">My SimFiles</h2>
		<div class="flex items-center gap-2">
			<!-- Page Size Selector -->
			{#if filteredSimFiles.length > 5}
				<select
					value={pageSize}
					aria-label="Songs per page"
					onchange={(event) =>
						handlePageSizeChange({ pageSize: Number(event.currentTarget.value) })}
					class="border-hairline bg-surface-2 text-base-text h-9 rounded-lg border px-2 text-xs"
				>
					<option value={5}>5 per page</option>
					<option value={10}>10 per page</option>
					<option value={20}>20 per page</option>
					<option value={50}>50 per page</option>
				</select>
			{/if}

			<button
				onclick={refreshSimFiles}
				disabled={simFileState.isLoading}
				class="border-hairline bg-surface-2 hover:bg-surface-3 text-base-text flex size-9 items-center justify-center rounded-lg border transition-colors disabled:opacity-50"
				aria-label="Refresh"
				title="Refresh"
			>
				<RefreshCw size="16" class={simFileState.isLoading ? 'animate-spin' : ''} />
			</button>
		</div>
	</div>

	<!-- Search Filter -->
	<div class="mx-5 mt-4">
		<div class="relative">
			<div class="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
				<Search size={16} class="text-base-text" />
			</div>
			<input
				type="text"
				bind:this={searchInput}
				value={searchQuery}
				aria-label="Search by song title or artist"
				oninput={(event) => changeSearch(event.currentTarget.value)}
				onkeydown={(event) => {
					if (event.key === 'Escape' && searchQuery && !event.isComposing) {
						event.preventDefault();
						clearSearch();
					}
				}}
				placeholder="Search by song title or artist..."
				class="border-hairline bg-base/60 text-hi placeholder-dim focus:border-cyan focus:ring-cyan/20 h-10 w-full rounded-lg border px-10 text-[13px] focus:ring-2 focus:outline-none"
			/>
			{#if searchQuery}
				<button
					onclick={clearSearch}
					class="text-base-text hover:text-hi absolute inset-y-0 right-0 flex items-center pr-3"
					aria-label="Clear search"
				>
					<X size={16} />
				</button>
			{/if}
		</div>
	</div>

	<div
		class="text-base-text mx-5 flex items-center justify-between gap-2 py-3 text-xs"
		role="status"
	>
		<span>
			{filteredSimFiles.length}
			{filteredSimFiles.length === 1 ? 'song' : 'songs'}
			{#if totalPages > 1}
				<span class="ml-1">· Page {currentPage} of {totalPages}</span>
			{/if}
		</span>
		{#if simFileState.fromCache}<span>Cached data</span>{/if}
	</div>
	<div class="min-h-0 flex-1 overflow-y-auto px-5 pb-5" bind:this={list}>
		{#if simFileState.isLoading}
			<div class="flex items-center justify-center py-8">
				<div class="text-base-text flex items-center gap-2">
					<RefreshCw size="16" class="animate-spin" />
					Loading simFiles...
				</div>
			</div>
		{:else if simFileState.error}
			<div class="border-red/40 bg-red/10 rounded-lg border p-4">
				<div class="text-red flex items-center gap-2">
					<span class="font-medium">Error:</span>
					{simFileState.error}
				</div>
			</div>
		{:else if simFileState.userSimFiles.length === 0}
			<div class="text-base-text py-8 text-center">
				<Music size="48" class="mx-auto mb-2 opacity-50" />
				<p>No simFiles found</p>
				<p class="text-sm">Upload some simFiles to get started</p>
			</div>
		{:else if filteredSimFiles.length === 0 && searchQuery.trim()}
			<div class="text-base-text py-8 text-center">
				<Search size="48" class="mx-auto mb-2 opacity-50" />
				<p>No simFiles found for "{searchQuery}"</p>
				<p class="text-sm">Try a different search term</p>
			</div>
		{:else}
			<div class="grid gap-3">
				{#each paginatedSimFiles as simFile (simFile.id)}
					<div
						class="aria-current:border-cyan/40 aria-current:bg-cyan/10 border-hairline bg-base/40 focus-visible:ring-cyan/40 hover:bg-surface-2 min-w-0 cursor-pointer rounded-xl border p-3 transition-colors focus-visible:ring-2 focus-visible:outline-none"
						role="button"
						data-simfile-id={simFile.id}
						aria-current={$workspaceStore.selectedCloudSimFile?.id === simFile.id
							? 'true'
							: undefined}
						tabindex="0"
						aria-label="View details for {simFile.title} by {simFile.artist}"
						onclick={() => workspaceStore.selectCloudSimFile(simFile)}
						onkeydown={(e) => {
							if (e.key === 'Enter' || e.key === ' ') {
								e.preventDefault();
								workspaceStore.selectCloudSimFile(simFile);
							}
						}}
					>
						<div class="flex flex-wrap items-start justify-between gap-2">
							<div class="min-w-0 flex-[1_1_13rem] wrap-anywhere">
								<h3 class="text-hi mb-1 text-sm font-semibold">
									{simFile.title}
								</h3>
								<div
									class="text-base-text flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
								>
									<div class="flex items-center gap-1">
										<User size="14" />
										{simFile.artist}
									</div>
									<div class="font-mono-alt flex items-center gap-1">
										<Music size="14" />
										{simFile.bpm} BPM
									</div>
									{#if simFile.publishDate}
										<div class="flex items-center gap-1">
											<Calendar size="14" />
											{formatPublishDate(simFile.publishDate)}
										</div>
									{/if}
								</div>
								{#if simFile.dtxFiles && simFile.dtxFiles.length > 0}
									<div class="mt-2">
										<span class="text-base-text text-xs">
											Levels: {simFile.dtxFiles
												.map((f) => formatLevel(f.level))
												.join(', ')}
										</span>
									</div>
								{/if}
							</div>
							<div class="flex items-center gap-2">
								{#if $linkedSongs.has(String(simFile.id))}
									<span
										class="border-cyan/40 bg-cyan/10 text-cyan flex items-center gap-1 rounded px-2 py-1 text-xs"
									>
										<Link size="12" />
										Linked
									</span>
								{/if}
								{#if simFile.isPublished}
									<span
										class="border-green/40 bg-green/10 text-green rounded px-2 py-1 text-xs"
									>
										Published
									</span>
								{:else}
									<span
										class="bg-surface-2 text-base-text rounded px-2 py-1 text-xs"
									>
										Draft
									</span>
								{/if}
							</div>
						</div>
					</div>
				{/each}
			</div>

			{#if simFileState.lastUpdated}
				<div class="text-base-text mt-4 text-center text-xs">
					Last updated {simFileState.lastUpdated.toLocaleString()}
				</div>
			{/if}
		{/if}
	</div>
	<!-- Pagination Component -->
	{#if filteredSimFiles.length > pageSize}
		<div class="border-hairline flex justify-center border-t py-2">
			<Pagination
				data={filteredSimFiles}
				page={currentPage}
				{pageSize}
				onPageChange={handlePageChange}
				onPageSizeChange={handlePageSizeChange}
				siblingCount={1}
				showFirstLastButtons={true}
				base="flex flex-wrap items-center justify-center"
				gap="gap-1"
				background=""
				padding="p-0"
				buttonBase="inline-flex h-8 min-w-8 items-center justify-center rounded-lg text-[13px] disabled:opacity-40"
				buttonActive="bg-cyan/15 text-cyan"
				buttonInactive="text-base-text"
				buttonHover="hover:bg-surface-3"
			/>
		</div>
	{/if}
</div>
