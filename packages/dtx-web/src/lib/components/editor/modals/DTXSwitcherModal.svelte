<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Modal } from '@dtx/common/components';
	import { editorSession } from '@dtx/common';
	import { workspaceService, type Workspace } from '$lib/services/workspaceService';
	import { EventBus } from '@dtx/common/game';
	import { EventType } from '@dtx/common/game';

	interface Props {
		show: boolean;
	}

	let { show = $bindable() }: Props = $props();

	// Internal state management
	let currentWorkspace = $state<Workspace | null>(workspaceService.getCurrentWorkspace());
	// Bumped per click so a slow parse from an earlier click cannot open its
	// chart after a newer click already did; also bumped on close/destroy so
	// a pending parse can neither commit its audio cache nor open a chart.
	let switchSeq = 0;

	// Refresh workspace when modal opens; closing invalidates pending parses.
	$effect(() => {
		if (show) {
			currentWorkspace = workspaceService.getCurrentWorkspace();
		} else {
			switchSeq++;
		}
	});

	onDestroy(() => {
		switchSeq++;
	});

	async function switchWorkspaceDTX(dtxPath: string) {
		if (!currentWorkspace) return;
		const seq = ++switchSeq;

		try {
			// Stop any existing preview to ensure clean re-draw when switching DTX files
			EventBus.emit(EventType.STOP_PREVIEW);

			const result = await workspaceService.parseDTXFile(currentWorkspace, dtxPath, {
				// The service commits the shared local: audio cache and the
				// workspace snapshot only while this parse is still wanted;
				// !show makes a mid-parse close synchronous — the $effect
				// switchSeq bump can run after an already-queued continuation.
				isCurrent: () => seq === switchSeq && show
			});
			if (seq !== switchSeq || !show) return;
			if (!result) {
				console.error('Failed to parse DTX file:', dtxPath);
				return;
			}

			const { dtxFile, simFile } = result;
			const dtxName =
				currentWorkspace.dtxFiles.find((file) => file.path === dtxPath)?.name ?? dtxPath;

			await editorSession.open({
				simfile: simFile,
				levels: [
					{
						id: dtxPath,
						label: dtxName.replace(/\.dtx$/i, ''),
						fileName: dtxPath,
						dtx: dtxFile
					}
				]
			});
			// A newer click may have superseded this one while open() was in
			// flight, or the modal may have closed; only the newest switch on
			// a still-open modal persists the workspace file.
			if (seq !== switchSeq || !show) return;

			// Switch workspace current DTX
			workspaceService.switchDTXFile(currentWorkspace, dtxPath);

			// Close modal
			show = false;
		} catch (error) {
			console.error('Error switching DTX file:', error);
		}
	}
</script>

<Modal bind:open={show} title="Switch DTX File">
	{#if currentWorkspace}
		<div class="space-y-4">
			<p class="text-gray-700">Select a DTX file from the current workspace:</p>
			<div class="max-h-64 space-y-2 overflow-y-auto">
				{#each currentWorkspace.dtxFiles as dtxFile (dtxFile.path)}
					<button
						class="w-full rounded-lg border p-3 text-left transition-colors {currentWorkspace.currentDTX ===
						dtxFile.path
							? 'border-blue-500 bg-blue-50'
							: 'border-gray-200 hover:bg-gray-50'}"
						onclick={() => switchWorkspaceDTX(dtxFile.path)}
					>
						<div class="font-medium text-gray-900">{dtxFile.name}</div>
						<div class="text-sm text-gray-500">{dtxFile.path}</div>
						{#if currentWorkspace.currentDTX === dtxFile.path}
							<div class="mt-1 text-xs font-medium text-blue-600">
								Currently active
							</div>
						{/if}
					</button>
				{/each}
			</div>
		</div>
	{/if}
</Modal>
