<script lang="ts">
	import { FolderTree, Check } from '@lucide/svelte';
	import { workspaceService } from '../services/workspaceService';

	interface Props {
		subWorkspace: string;
		isActive: boolean;
	}

	let { subWorkspace, isActive }: Props = $props();

	const handleSelectSubWorkspace = async () => {
		try {
			if (isActive) {
				// If already active, deselect it
				await workspaceService.setCurrentSubWorkspace(null);
			} else {
				// Select this sub-workspace
				await workspaceService.setCurrentSubWorkspace(subWorkspace);
			}
		} catch (error) {
			console.error('Error selecting sub-workspace:', error);
		}
	};

	// Remove the DTXFiles. prefix for display
	let displayName = $derived(subWorkspace.replace(/^DTXFiles\./, ''));
</script>

<button
	class="border-hairline hover:bg-surface-3 flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-lg border px-2.5 text-xs font-medium transition-colors {isActive
		? 'border-cyan/40 bg-cyan/10 text-cyan'
		: 'bg-surface-2 text-base-text'}"
	onclick={handleSelectSubWorkspace}
	aria-pressed={isActive}
	title={displayName}
	aria-label={`${isActive ? 'Deselect' : 'Select'} sub-workspace ${displayName}`}
>
	{#if isActive}
		<Check size={15} class="shrink-0" />
	{:else}
		<FolderTree size={15} class="text-dim shrink-0" />
	{/if}
	<span class="truncate">{displayName}</span>
</button>
