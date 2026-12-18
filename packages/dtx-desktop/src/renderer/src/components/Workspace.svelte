<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { workspaceStore, type TreeNode } from '../stores/workspaceStore';
	import { matchesLibrarySearch } from '../lib/libraryTree';
	import { workspaceService } from '../services/workspaceService';
	import { Folder, FolderOpen, Loader, RefreshCw, X, Plus, Search } from '@lucide/svelte';
	import WorkspaceTree from './WorkspaceTree.svelte';
	import SubWorkspaceItem from './SubWorkspaceItem.svelte';
	import WorkspaceBookmarksMenu from './WorkspaceBookmarksMenu.svelte';
	import { linkingService } from '../services/linkingService';
	import { authStore } from '../stores/authStore';
	import { simFileStore } from '../stores/simFileStore';
	import { catalogModelsWithLinkageCache, catalogRecordLabel } from '../lib/catalogRecord';
	import { linkageCacheService } from '../services/linkageCacheService';
	import type { DriveLinkCandidate, DriveRestoreCandidate } from '../stores/workspaceStore';
	import { _ } from 'svelte-i18n';

	const workspacePath = $derived($workspaceStore.path);
	const currentSubWorkspace = $derived($workspaceStore.currentSubWorkspace);
	const subWorkspaces = $derived($workspaceStore.subWorkspaces);
	const treeStructure = $derived($workspaceStore.treeStructure);
	const view = $derived($workspaceStore.libraryView);
	let searchQuery = $derived(view.query);
	let searchInput: HTMLInputElement | undefined = $state();
	let contents: HTMLElement | undefined = $state();
	let scrollTop = 0;
	let refreshing = $state(false);

	const driveCandidates = $derived<DriveLinkCandidate[]>($workspaceStore.driveCandidates);
	const driveLoadedSongCount = $derived($workspaceStore.driveLoadedSongCount);
	const driveRestoreCandidates = $derived<DriveRestoreCandidate[]>(
		$workspaceStore.driveRestoreCandidates ?? []
	);
	// Catalog models already loaded for this owner — confirmation previews
	// label each write target with its catalog id (plus title/artist when
	// the record is local) without triggering any new fetch. The v2
	// linkage cache's cloudSongData fills ids the loaded list misses.
	// Reading the offer stores keeps labels fresh as links change.
	const catalogModelsById = $derived.by(() => {
		void $workspaceStore.driveCandidates;
		void $workspaceStore.driveRestoreCandidates;
		return catalogModelsWithLinkageCache(
			$simFileStore.userSimFiles,
			linkageCacheService.getCache()
		);
	});
	let showBatchPreview = $state(false);
	let showRestorePreview = $state(false);
	let restoreBusy = $state(false);
	let batchBusy = $state(false);
	let batchError = $state<string | null>(null);

	// Batch error/preview state belongs to the view+owner it started in:
	// a workspace/subworkspace or account switch must not leave a stale
	// error or an actionable preview behind.
	$effect(() => {
		workspacePath;
		currentSubWorkspace;
		$authStore.user?.id;
		batchError = null;
		showBatchPreview = false;
		showRestorePreview = false;
	});

	// App hydration and workspace transitions already load the tree. Restoring
	// the view here preserves expanded folders and avoids another native scan.
	$effect(() => {
		scrollTop = view.scrollTop;
		if (contents) contents.scrollTop = scrollTop;
		// A reveal (e.g. "Open local song") remounts Workspace; scrolling the
		// selected row here, after the restore, stops the saved offset from
		// undoing AppShell's scrollIntoView regardless of effect order.
		const selectedPath = untrack(() => $workspaceStore.selectedSong?.path);
		if (!selectedPath || !contents) return;
		for (const row of contents.querySelectorAll<HTMLElement>('[data-song-path]')) {
			if (row.getAttribute('data-song-path') === selectedPath) {
				row.scrollIntoView?.({ block: 'nearest' });
				break;
			}
		}
	});
	onDestroy(() => workspaceStore.saveLibraryView({ query: searchQuery, scrollTop }));

	const refresh = async () => {
		if (refreshing) return;
		refreshing = true;
		try {
			await workspaceService.loadSubWorkspaces();
			await workspaceService.loadTreeStructure();
		} finally {
			refreshing = false;
		}
	};

	// Exact matches awaiting explicit confirmation. Already-restored server
	// links (node linked to the same simfile) are not re-offered.
	// Restore offers are re-filtered to the CURRENT loaded tree and to
	// songs not already displaying a durable device link.
	const restoreCandidates = $derived.by(() => {
		const loadedPaths = new Set(
			linkingService.collectLoadedSongNodes(treeStructure).map((n) => n.path)
		);
		const linkedByPath = new Map(
			linkingService
				.collectLoadedSongNodes(treeStructure)
				.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
		);
		return driveRestoreCandidates.filter(
			(candidate) => loadedPaths.has(candidate.path) && !linkedByPath.get(candidate.path)
		);
	});

	const handleConfirmRestore = async () => {
		if (restoreBusy) return;
		restoreBusy = true;
		batchError = null;
		const capturedPath = workspacePath;
		const capturedSubWorkspace = currentSubWorkspace;
		const capturedUserId = $authStore.user?.id ?? null;
		// Scope generation: an A→B→A subworkspace switch passes every value
		// comparison but must still invalidate the confirmation.
		const generationToken = linkingService.captureGeneration();
		const isCurrent = () =>
			workspacePath === capturedPath &&
			currentSubWorkspace === capturedSubWorkspace &&
			($authStore.user?.id ?? null) === capturedUserId &&
			linkingService.isGenerationCurrent(generationToken);
		try {
			const { failed, stopped } = await linkingService.confirmRestoreCandidates(
				restoreCandidates,
				isCurrent
			);
			if (stopped) {
				batchError = $_('googleDrive.backup.batchStopped');
			} else if (failed.length > 0) {
				batchError = $_('googleDrive.backup.restoreFailed', {
					values: { count: String(failed.length) }
				});
			} else {
				showRestorePreview = false;
			}
		} finally {
			restoreBusy = false;
		}
	};

	const batchCandidates = $derived.by(() => {
		const linkedByPath = new Map(
			linkingService
				.collectLoadedSongNodes(treeStructure)
				.map((n) => [n.path, n.linkedSimFileId ? String(n.linkedSimFileId) : null])
		);
		return driveCandidates.filter((candidate) => {
			// Only songs in the CURRENT loaded tree are eligible — a stale
			// candidate from a previous view must never be batch-confirmed.
			if (!linkedByPath.has(candidate.path)) return false;
			if (!linkingService.isBatchConfirmable(candidate)) return false;
			// Exclude only an existing SERVER association already pointing at
			// the tree's id: a device-only link surfacing as candidateSimfileId
			// still needs its backup association written by the batch.
			const linkedId = candidate.linkedSimfileId;
			const treeId = linkedByPath.get(candidate.path) ?? null;
			if (linkedId !== null && treeId === linkedId) return false;
			// A stale candidate whose target disagrees with the current device
			// association must not be offered after a manual catalog link.
			const targetId = linkedId ?? candidate.candidateSimfileId;
			return treeId === null || targetId === treeId;
		});
	});

	const handleConfirmBatch = async () => {
		if (batchBusy) return;
		batchBusy = true;
		batchError = null;
		// Rechecked before every write inside the batch loop: if the owner
		// or the viewed workspace/subworkspace changed mid-batch, remaining
		// confirmations abort instead of writing unseen associations.
		const capturedPath = workspacePath;
		const capturedSubWorkspace = currentSubWorkspace;
		const capturedUserId = $authStore.user?.id ?? null;
		const isCurrent = () =>
			workspacePath === capturedPath &&
			currentSubWorkspace === capturedSubWorkspace &&
			($authStore.user?.id ?? null) === capturedUserId;
		try {
			const { failed, stopped } = await linkingService.confirmCandidates(
				batchCandidates,
				isCurrent
			);
			if (stopped) {
				batchError = $_('googleDrive.backup.batchStopped');
			} else if (failed.length > 0) {
				batchError = $_('googleDrive.backup.batchFailed', {
					values: { count: String(failed.length) }
				});
			} else {
				showBatchPreview = false;
			}
		} finally {
			batchBusy = false;
		}
	};

	const resetScroll = () => {
		if (contents) contents.scrollTop = 0;
		scrollTop = 0;
	};
	const clearSearch = () => {
		searchQuery = '';
		resetScroll();
		searchInput?.focus();
	};

	// Filter tree nodes based on search query
	const filterTreeNodes = (nodes: TreeNode[], query: string): TreeNode[] => {
		const term = query.trim().toLowerCase();
		if (!term) return nodes;

		const filterNode = (node: TreeNode): TreeNode | null => {
			const matches = matchesLibrarySearch(node, term);

			// Filter children recursively
			const filteredChildren = node.children
				.map((child) => filterNode(child))
				.filter((child) => child !== null);

			// Include node if it matches or has matching children
			if (matches || filteredChildren.length > 0) {
				return {
					...node,
					children: filteredChildren,
					// Auto-expand nodes that have matching children
					isExpanded: filteredChildren.length > 0 || node.isExpanded
				};
			}

			return null;
		};

		return nodes.map((node) => filterNode(node)).filter((node) => node !== null);
	};

	// Get filtered tree structure
	const filteredTreeStructure = $derived(filterTreeNodes(treeStructure, searchQuery));
</script>

<div class="bg-surface-1 flex h-full min-w-0 flex-col">
	<div
		class="border-hairline flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-5 py-4"
	>
		<h2 class="font-display text-hi flex items-center gap-2 text-xl font-semibold">
			<Folder size={20} class="text-magenta" />Library
		</h2>
		{#if workspacePath}
			<div class="flex gap-2">
				<button
					class="bg-magenta flex h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold text-[#16001a] transition-colors hover:bg-pink-400"
					onclick={() => workspaceStore.showNewSongForm()}
					aria-label="Create new song"
				>
					<Plus size={16} /> New Song
				</button>
				<button
					class="border-hairline bg-surface-2 text-base-text hover:bg-surface-3 hover:text-hi flex size-9 items-center justify-center rounded-lg border transition-colors"
					onclick={refresh}
					disabled={refreshing || $workspaceStore.isLoading}
					title="Refresh workspace"
					aria-label="Refresh workspace"
					aria-busy={refreshing}
				>
					<RefreshCw size={16} class={refreshing ? 'animate-spin' : ''} />
				</button>
				<button
					class="border-hairline bg-surface-2 text-base-text hover:bg-red/10 hover:text-red flex size-9 items-center justify-center rounded-lg border transition-colors"
					onclick={() => workspaceService.clearWorkspace()}
					title="Clear workspace"
					aria-label="Clear workspace"
				>
					<X size={17} />
				</button>
			</div>
		{/if}
	</div>
	{#if $workspaceStore.isLoading}
		<div
			class="text-base-text flex flex-1 items-center justify-center gap-3 text-sm"
			role="status"
		>
			<Loader size={20} class="text-magenta animate-spin" />
			Loading workspace...
		</div>
	{:else if $workspaceStore.error}
		<div
			class="border-red/40 bg-red/10 text-red m-5 rounded-lg border p-4 text-sm"
			role="alert"
		>
			<p>{$workspaceStore.error}</p>
			<button
				class="bg-surface-2 text-hi hover:bg-surface-3 mt-3 rounded-lg px-3 py-2"
				onclick={() => (workspacePath ? refresh() : workspaceService.selectWorkspace())}
				aria-label="Try again"
			>
				Try Again
			</button>
		</div>
	{:else if !workspacePath}
		<div
			data-testid="empty-workspace"
			class="flex flex-1 flex-col items-center justify-center gap-4 px-6 pb-24 text-center"
		>
			<FolderOpen size={38} class="text-magenta" />
			<div>
				<h3 class="font-display text-hi text-xl font-semibold">Open your DTX library</h3>
				<p class="text-base-text mt-2 text-sm">
					Choose a folder of songs or open a bookmark.
				</p>
			</div>
			<WorkspaceBookmarksMenu />
		</div>
	{:else}
		<div class="flex shrink-0 flex-wrap items-center gap-3 px-5 pt-4 pb-3">
			<WorkspaceBookmarksMenu />
			<div class="relative min-w-0 flex-[1_1_13rem]">
				<Search
					size={16}
					class="text-dim pointer-events-none absolute top-1/2 left-3 -translate-y-1/2"
				/>
				<input
					type="text"
					bind:this={searchInput}
					bind:value={searchQuery}
					oninput={resetScroll}
					onkeydown={(event) => {
						if (event.key === 'Escape' && !event.isComposing && searchQuery) {
							event.preventDefault();
							clearSearch();
						}
					}}
					aria-label="Search songs and folders"
					placeholder="Search songs and folders..."
					class="border-hairline bg-base/60 text-hi placeholder-dim focus:border-cyan focus:ring-cyan/20 h-10 w-full rounded-lg border px-10 text-[13px] transition-colors focus:ring-2 focus:outline-none"
				/>
				{#if searchQuery}
					<button
						onclick={clearSearch}
						class="text-base-text hover:text-hi absolute inset-y-0 right-0 flex w-10 items-center justify-center"
						aria-label="Clear search"
					>
						<X size={16} />
					</button>
				{/if}
			</div>
		</div>
		<div
			bind:this={contents}
			role="region"
			aria-label="Library contents"
			onscroll={(event) => (scrollTop = event.currentTarget.scrollTop)}
			class="min-h-0 flex-1 overflow-y-auto px-5 pb-5"
		>
			{#if subWorkspaces.length > 0}
				<div class="mb-4 flex flex-wrap gap-2">
					{#each subWorkspaces as subWorkspace (subWorkspace)}
						<SubWorkspaceItem
							{subWorkspace}
							isActive={currentSubWorkspace === subWorkspace}
						/>
					{/each}
				</div>
			{/if}

			{#if batchError}
				<p
					class="border-red/40 bg-red/10 text-red mb-4 rounded-lg border p-3 text-sm"
					role="alert"
				>
					{batchError}
				</p>
			{/if}

			{#if restoreCandidates.length > 0}
				<div class="border-amber/40 bg-amber/10 mb-4 rounded-lg border p-3">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<p class="text-amber text-sm">
							{$_('googleDrive.backup.restoreSummary', {
								values: { count: String(restoreCandidates.length) }
							})}
						</p>
						<button
							class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
							onclick={() => (showRestorePreview = !showRestorePreview)}
							disabled={restoreBusy}
							aria-expanded={showRestorePreview}
						>
							{$_('googleDrive.backup.batchReview')}
						</button>
					</div>
					{#if showRestorePreview}
						<ul class="mt-2 space-y-1">
							{#each restoreCandidates as candidate (candidate.path)}
								<li class="text-hi text-sm">
									{candidate.name} → {candidate.folderName ??
										candidate.folderId ??
										'—'}
									<span class="text-dim text-xs">
										· {catalogRecordLabel(
											catalogModelsById,
											candidate.simfileId
										)}
									</span>
								</li>
							{/each}
						</ul>
						<div class="mt-2 flex gap-2">
							<button
								class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none disabled:opacity-50"
								onclick={handleConfirmRestore}
								disabled={restoreBusy}
							>
								{restoreBusy
									? $_('googleDrive.backup.working')
									: $_('googleDrive.backup.restoreConfirm')}
							</button>
							<button
								class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
								onclick={() => (showRestorePreview = false)}
								disabled={restoreBusy}
							>
								{$_('googleDrive.backup.batchCancel')}
							</button>
						</div>
					{/if}
				</div>
			{/if}

			{#if batchCandidates.length > 0}
				<div class="border-cyan/40 bg-cyan/10 mb-4 rounded-lg border p-3">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<p class="text-cyan text-sm">
							{$_('googleDrive.backup.batchSummary', {
								values: {
									matches: String(batchCandidates.length),
									loaded: String(driveLoadedSongCount)
								}
							})}
						</p>
						<div class="flex gap-2">
							<button
								class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
								onclick={() => (showBatchPreview = !showBatchPreview)}
								disabled={batchBusy}
								aria-expanded={showBatchPreview}
							>
								{$_('googleDrive.backup.batchReview')}
							</button>
						</div>
					</div>
					{#if showBatchPreview}
						<ul class="mt-2 space-y-1">
							{#each batchCandidates as candidate (candidate.path)}
								<li class="text-hi text-sm">
									{candidate.name} → {candidate.folderName ??
										candidate.folderId ??
										'—'}
									<span class="text-dim text-xs">
										· {catalogRecordLabel(
											catalogModelsById,
											candidate.linkedSimfileId ??
												candidate.candidateSimfileId
										)}
									</span>
								</li>
							{/each}
						</ul>
						<p class="text-dim mt-2 text-xs">{$_('googleDrive.backup.pendingSync')}</p>
						<div class="mt-2 flex gap-2">
							<button
								class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none disabled:opacity-50"
								onclick={handleConfirmBatch}
								disabled={batchBusy}
							>
								{batchBusy
									? $_('googleDrive.backup.working')
									: $_('googleDrive.backup.batchLinkAll')}
							</button>
							<button
								class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
								onclick={() => (showBatchPreview = false)}
								disabled={batchBusy}
							>
								{$_('googleDrive.backup.batchCancel')}
							</button>
						</div>
					{/if}
				</div>
			{/if}

			<h3
				class="text-base-text font-display mb-2 truncate text-xs font-semibold tracking-widest uppercase"
			>
				{currentSubWorkspace
					? `Tree: ${currentSubWorkspace.replace(/^DTXFiles\./, '')}`
					: 'Workspace Tree'}
			</h3>
			<p class="sr-only">
				{currentSubWorkspace
					? 'Showing contents of selected sub-workspace'
					: 'Showing all folders in workspace'}
			</p>
			{#if filteredTreeStructure.length > 0}
				<div class="border-hairline bg-base/40 rounded-xl border p-1.5">
					<WorkspaceTree
						nodes={filteredTreeStructure}
						selectedPath={$workspaceStore.selectedSong?.path}
					/>
				</div>
			{:else}
				<div
					class="border-hairline text-base-text rounded-xl border p-6 text-center text-sm wrap-anywhere"
					role="status"
				>
					{#if searchQuery.trim()}
						No results found for "{searchQuery}"
					{:else}
						No folders found
					{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>
