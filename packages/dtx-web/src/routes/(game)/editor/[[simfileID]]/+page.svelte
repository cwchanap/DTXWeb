<script lang="ts">
	import Main, { type TPhaserRef } from '@dtx/common/game';
	import { Editor } from '@dtx/common/game';
	import { onMount, onDestroy } from 'svelte';
	import { DTXFile, SimFile, readChartText, editorSession } from '@dtx/common';
	import { get } from 'svelte/store';
	import { EventType } from '@dtx/common/game';
	import { PUBLIC_SIMFILE_BUCKET_URL } from '$env/static/public';
	import store from '$lib/store';
	import { EventBus } from '@dtx/common/game';
	import { goto } from '$app/navigation';
	import { resolve as resolvePath } from '$app/paths';
	import { Modal } from '@dtx/common/components';
	import EditorTips from '$lib/components/editor/EditorTips.svelte';
	import EditorNavigation from '$lib/components/editor/EditorNavigation.svelte';
	import EditorTabs from '$lib/components/editor/EditorTabs.svelte';
	import DifficultyModal from '$lib/components/editor/modals/DifficultyModal.svelte';
	import SoundLibraryModal from '$lib/components/editor/modals/SoundLibraryModal.svelte';
	import WorkspaceManagerModal from '$lib/components/editor/modals/WorkspaceManagerModal.svelte';
	import ExportWorkspaceModal from '$lib/components/editor/modals/ExportWorkspaceModal.svelte';
	import DTXSwitcherModal from '$lib/components/editor/modals/DTXSwitcherModal.svelte';
	import NewFileModal from '$lib/components/editor/modals/NewFileModal.svelte';
	import { SoundLibrary } from '$lib/services/soundLibrary';
	import toastStore from '$lib/toaster';
	import { workspaceService, type Workspace } from '$lib/services/workspaceService';
	// Use the data prop directly since SvelteKit handles the typing
	interface SimFileMetadata {
		title: string;
		levels: {
			[key: number]:
				| {
						label: string;
						fileName: string;
				  }
				| undefined;
		};
	}

	interface Props {
		data: {
			simfileID: string | null;
			metadata: SimFileMetadata | null; // null only for local files (no simfileID)
		};
	}

	let { data }: Props = $props();

	let phaserRef: TPhaserRef = { game: null, scene: null };
	let currentTab: number = $state(0);
	let isPreviewing = $state(false);
	let isTabsCollapsed = $state(false);
	let hasSimfile = $state(false);
	// A remote chart is the only one whose SimFile carries SET.def levels;
	// workspace SimFiles and file imports have none, matching the old
	// getAvailableLevels() empty-modal behavior.
	let isRemoteChart = $state(false);
	// Route value: preload + redirect only. Children get the committed id —
	// session.currentSimfileID — so a superseded remote route cannot leave
	// them pointing at a chart the session no longer has open.
	let simfileID = $state('');
	let committedSimfileID = $state('');
	let showDifficultyModal = $state(false);
	let showTips = $state(false);
	let showSoundLibraryModal = $state(false);
	let showImportResultModal = $state(false);
	let showRefreshResultModal = $state(false);
	let showImportErrorModal = $state(false);
	let showNewFileModal = $state(false);
	let showWorkspaceSwitchModal = $state(false);
	let showDTXSwitchModal = $state(false);
	let showExportWorkspaceModal = $state(false);
	let importResultMessage = $state('');
	let refreshResultMessage = $state('');
	let importErrorMessage = $state('');
	let currentWorkspace = $state<Workspace | null>(null);
	let availableWorkspaces = $state<Workspace[]>([]);
	let destroyed = false;
	let disconnect: (() => void) | undefined;
	// Bumped by every chart intent — remote preload, file import, new-file
	// reset, or a foreign session write such as the workspace switcher's
	// open — so a late async continuation cannot open or reset a chart the
	// user already replaced; onDestroy bumps it too.
	let chartSeq = 0;
	// Session writes this page initiates (open/switchDifficulty) publish
	// loading:true synchronously; selfSessionWrite marks them so the state
	// subscription below only counts foreign writes as newer chart intents.
	let selfSessionWrite = false;
	let unsubscribeSession: (() => void) | undefined;
	const storeUnsubscribes: (() => void)[] = [];
	// Top-level alias: $-subscription needs a plain identifier, not editorSession.state.
	const sessionState = editorSession.state;
	const availableLevels = $derived(
		isRemoteChart
			? $sessionState.levels.map((l) => ({
					level: Number(l.id),
					label: l.label,
					isActive: l.id === $sessionState.current
				}))
			: []
	);

	function exportFile() {
		// Same readiness state as Save: before the import reaches the scene,
		// the store's notes are not this chart's, and an export would write
		// them over the file.
		if (!$sessionState.ready || $sessionState.loading) {
			toastStore.warning({
				title: 'Chart still loading',
				description: 'Wait for the chart to finish loading before exporting.'
			});
			return;
		}
		const dtxFile = get(store.currentDtxFile);
		const notes = get(store.editorNotes);
		// The store's chips are authoritative: sounds added in the Sound tab
		// exist only here, never on the parsed file.
		const sounds = get(store.currentSoundChip);
		if (dtxFile?.hasDamagedBytes) {
			toastStore.warning({
				title: 'Export warning',
				description:
					'This chart contains unreadable bytes; the exported file cannot preserve them.'
			});
		}
		dtxFile
			?.export(notes, {
				sounds,
				onWarning: (message) =>
					toastStore.warning({ title: 'Export warning', description: message })
			})
			?.catch((error: unknown) => {
				console.error('Export failed:', error);
				toastStore.error({
					title: 'Export failed',
					description: error instanceof Error ? error.message : String(error)
				});
			});
	}

	function importFile() {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = '.dtx';
		input.onchange = handleFileImport;
		input.click();
	}

	function importFolder() {
		console.log('🔧 IMPORT DEBUG: importFolder called');
		const input = document.createElement('input');
		input.type = 'file';
		input.webkitdirectory = true;
		input.multiple = true;
		input.onchange = handleFolderImport;
		console.log('🔧 IMPORT DEBUG: About to trigger file dialog');
		input.click();
	}

	async function handleFolderImport(event: Event) {
		console.log('🔧 IMPORT DEBUG: handleFolderImport called', { event });
		const target = event.target as HTMLInputElement;
		const files = target.files;
		console.log('🔧 IMPORT DEBUG: Files selected', { fileCount: files?.length || 0 });
		if (!files || files.length === 0) {
			console.log('🔧 IMPORT DEBUG: No files selected, returning');
			return;
		}

		try {
			console.log('🔧 IMPORT DEBUG: Starting workspace import');
			const workspace = await workspaceService.importFolder(files);
			currentWorkspace = workspace;

			// Refresh available workspaces list
			availableWorkspaces = workspaceService.getWorkspaces();

			// Switch to the first DTX file in the workspace
			if (workspace.dtxFiles.length > 0) {
				// Note: The actual DTX switching logic is now in DTXSwitcherModal
				// This is a simplified version for folder import
				currentWorkspace = workspace;
			}

			// Set current workspace
			workspaceService.setCurrentWorkspace(workspace);

			importResultMessage = `Imported workspace "${workspace.name}"\n- ${workspace.dtxFiles.length} DTX files\n- ${workspace.audioFiles.length} audio files added to sound library`;
			showImportResultModal = true;
		} catch (error) {
			console.error('Error importing folder:', error);
			importErrorMessage = 'Failed to import folder. Please check the folder contents.';
			showImportErrorModal = true;
		}
	}

	function showWorkspaceManager() {
		showWorkspaceSwitchModal = true;
	}

	function showDTXSwitcher() {
		showDTXSwitchModal = true;
	}

	async function switchToWorkspace(workspace: Workspace) {
		try {
			// Stop any existing preview
			EventBus.emit(EventType.STOP_PREVIEW);

			// Set the workspace as current
			currentWorkspace = workspace;
			workspaceService.setCurrentWorkspace(workspace);

			showWorkspaceSwitchModal = false;
		} catch (error) {
			console.error('Error switching workspace:', error);
		}
	}

	function showWorkspaceExporter() {
		showExportWorkspaceModal = true;
	}

	async function handleFileImport(event: Event) {
		const target = event.target as HTMLInputElement;
		const file = target.files?.[0];
		if (!file) return;

		const seq = ++chartSeq;
		try {
			// Decode through the shared chart reader (BOM, strict UTF-8,
			// Shift-JIS, tolerant on damaged bytes).
			const { text, damaged } = readChartText(await file.arrayBuffer());
			if (destroyed || seq !== chartSeq) return;

			const dtxFile = new DTXFile();
			dtxFile.hasDamagedBytes = damaged;
			await dtxFile.parseFromText(text);
			if (destroyed || seq !== chartSeq) return;

			await sessionWrite(() =>
				editorSession.open({
					levels: [
						{ id: file.name, label: 'Imported', fileName: file.name, dtx: dtxFile }
					]
				})
			);
		} catch (error) {
			if (destroyed || seq !== chartSeq) return;
			console.error('Error importing DTX file:', error);
			importErrorMessage = 'Failed to import DTX file. Please check the file format.';
			showImportErrorModal = true;
		}
	}

	function getEditorScene(): Editor | null {
		return (phaserRef.game?.scene.getScene(Editor.key) ?? null) as Editor | null;
	}

	// Runs a session mutation with selfSessionWrite held only for the
	// synchronous call: open/switchDifficulty publish loading:true in their
	// synchronous prefix, which the state subscription must not mistake for
	// a foreign chart intent. The flag clears before awaiting so a foreign
	// open publishing during the await still bumps chartSeq — e.g. it can
	// then suppress this write's own failure handling in the caller.
	async function sessionWrite<T>(write: () => Promise<T>): Promise<T> {
		selfSessionWrite = true;
		let result: Promise<T>;
		try {
			result = write();
		} finally {
			selfSessionWrite = false;
		}
		return await result;
	}

	function newFile() {
		const editorScene = getEditorScene();
		if (editorScene?.getDirty()) {
			showNewFileModal = true;
			return;
		}
		createNewFile();
	}

	function createNewFile(redirectOnRemote = true) {
		// Invalidate any pending preload or import before resetting.
		chartSeq++;
		editorSession.reset(new DTXFile(), 'New Chart');

		// If we're currently in a remote chart, redirect to local workspace after cleanup
		if (redirectOnRemote && simfileID) {
			goto(resolvePath('/editor'));
		}
	}

	const handleValidationError = (message: string) => {
		toastStore.error({ title: message });
	};

	// The directory part of a remote level's canonical object key inside the
	// simfile, e.g. '42/song/a.dtx' → 'song'; undefined at the simfile root.
	// Browser URL resolution applies dot segments in the fetched chart key, so
	// the sample directory must follow the canonical key rather than the
	// authored candidate string. Empty segments stay significant here: R2 keys
	// can contain them, and collapsing them would point samples at a different
	// directory.
	function remoteSampleDir(simfileId: string, objectKey: string | undefined): string | undefined {
		if (!objectKey) return undefined;
		const canonicalSegments: string[] = [];
		for (const segment of objectKey.split('/')) {
			if (segment === '.') continue;
			if (segment === '..') {
				canonicalSegments.pop();
				continue;
			}
			canonicalSegments.push(segment);
		}
		if (canonicalSegments[0] !== simfileId) return undefined;
		const directorySegments = canonicalSegments.slice(1, -1);
		return directorySegments.length > 0 ? directorySegments.join('/') : undefined;
	}

	onMount(async () => {
		// Connect before any await so an unmount during the first load still
		// bumps the session's sequence and drops the late open().
		disconnect = editorSession.connect();
		// A session write this page did not start — the workspace switcher's
		// open — is a newer chart intent too: bump chartSeq so a pending
		// preload or import cannot overwrite it. This page's own writes are
		// flagged through sessionWrite and skipped here.
		unsubscribeSession = sessionState.subscribe((s) => {
			if (s.loading && !selfSessionWrite) {
				chartSeq++;
			}
		});

		storeUnsubscribes.push(
			store.isPreviewing.subscribe((value) => {
				isPreviewing = value;
			}),
			store.currentSimfile.subscribe((value) => {
				hasSimfile = !!value;
				isRemoteChart = !!value && Object.keys(value.levels ?? {}).length > 0;
			}),
			// Children key off the committed chart, not the route: a remote
			// preload superseded by an import leaves the route id stale.
			store.currentSimfileID.subscribe((value) => {
				committedSimfileID = value ?? '';
			})
		);
		simfileID = data.simfileID || '';

		EventBus.on(EventType.VALIDATION_ERROR, handleValidationError);

		// Load current workspace and available workspaces
		currentWorkspace = workspaceService.getCurrentWorkspace();
		availableWorkspaces = workspaceService.getWorkspaces();

		if (!simfileID) {
			// Try to restore workspace from localStorage or URL

			if (currentWorkspace && currentWorkspace.currentDTX) {
				// Disconnect retains the session chart, so a chart left open by
				// a previous mount is still here — whatever its provenance.
				// The fresh Editor instance re-applies the committed chart's
				// notes via editorSession's EDITOR_LOADED path, so scene,
				// stores and measure count all land on committed content.
				// But a fresh browser session has committed nothing: without
				// a commit, remount rehydration skips (sessionChart stays
				// null) while draft edits still accumulate in the stores —
				// a later remount would draw a blank scene over notes export
				// can still see. Commit the blank now so the same
				// committed-state semantics apply uniformly; stores are
				// pristine at this point, so nothing is lost.
				if (!editorSession.hasCommittedChart()) {
					createNewFile();
				}
				// Note: Detailed DTX switching is now handled by DTXSwitcherModal
				// For initialization, we'll keep a simplified version
				return;
			}

			newFile();
			return;
		}

		const seq = ++chartSeq;
		try {
			// In production, we should always have server-side metadata
			// In development, fall back to client-side fetching if needed
			const simfile = data.metadata
				? await SimFile.parseFromRemoteURLWithMetadata(
						simfileID,
						PUBLIC_SIMFILE_BUCKET_URL,
						data.metadata
					)
				: await SimFile.parseFromRemoteURL(simfileID, PUBLIC_SIMFILE_BUCKET_URL);

			if (destroyed || seq !== chartSeq) return;

			if (!data.metadata) {
				console.warn(
					'Using client-side SET.def fetching in development - this should not happen in production'
				);
			}

			// Highest numeric slot first; slot strings key the levels so two
			// SET.def references to the same file stay distinct.
			const levels = Object.entries(simfile.levels)
				.flatMap(([slot, level]) => {
					if (level === undefined) return [];
					const dtx = level.file;
					return [
						{
							id: String(slot),
							label: level.label,
							fileName: dtx.getFileName() ?? String(slot),
							dtx,
							sampleDir: remoteSampleDir(simfileID, level.objectKey)
						}
					];
				})
				.sort((a, b) => Number(b.id) - Number(a.id));

			await sessionWrite(() =>
				editorSession.open({
					simfileId: simfileID,
					simfile,
					levels
				})
			);
		} catch (error) {
			if (destroyed || seq !== chartSeq) return;
			console.error('Error loading simfile:', error);
			toastStore.error({ title: 'Failed to load chart', duration: 3000 });
			createNewFile();
		}
	});

	onDestroy(() => {
		disconnect?.();
		unsubscribeSession?.();
		for (const unsubscribe of storeUnsubscribes) unsubscribe();
		destroyed = true;
		chartSeq++;
		EventBus.off(EventType.VALIDATION_ERROR, handleValidationError);
	});

	async function refreshSoundLibraryLinks() {
		const soundChips = get(store.currentSoundChip);
		if (!soundChips || soundChips.length === 0) {
			refreshResultMessage = 'No sound chips in current chart to refresh';
			showRefreshResultModal = true;
			return;
		}

		let matched = 0;
		let notFound = 0;

		try {
			// Update sound chips with files from library
			const updatedSoundChips = await Promise.all(
				soundChips.map(async (chip) => {
					// If already has a file, skip
					if (chip.file) {
						return chip;
					}

					// Try to find by filename in library
					const libraryFiles = SoundLibrary.findByFileName(chip.fileName);
					if (libraryFiles.length > 0) {
						// Use the first match (most recent if multiple)
						const libraryFile = libraryFiles[0];
						const file = SoundLibrary.toFile(libraryFile);
						if (file) {
							chip.file = file;
							matched++;
						} else {
							notFound++;
						}
					} else {
						notFound++;
					}

					return chip;
				})
			);

			// Publish the chips with their refreshed library files
			editorSession.setSoundChips(updatedSoundChips);

			// Show result
			let message = `Refresh complete:\n${matched} files matched`;
			if (notFound > 0) {
				message += `\n${notFound} files not found in library`;
			}
			refreshResultMessage = message;
			showRefreshResultModal = true;
		} catch (error) {
			console.error('Error refreshing sound library links:', error);
			refreshResultMessage = 'Failed to refresh sound library links';
			showRefreshResultModal = true;
		}
	}
</script>

<div
	data-testid="editor-root"
	class="grid h-screen grid-cols-1 grid-rows-[auto_1fr]"
	style="background: var(--music-bg-primary);"
>
	<!-- Animated background elements -->
	<div class="pointer-events-none absolute inset-0 opacity-20">
		<div
			class="absolute top-20 left-10 h-32 w-32 animate-pulse rounded-full bg-gradient-to-br from-purple-500 to-pink-500 blur-xl"
		></div>
		<div
			class="absolute top-40 right-20 h-24 w-24 animate-pulse rounded-full bg-gradient-to-br from-cyan-500 to-blue-500 blur-lg"
			style="animation-delay: 1s;"
		></div>
		<div
			class="absolute bottom-20 left-1/3 h-40 w-40 animate-pulse rounded-full bg-gradient-to-br from-amber-500 to-orange-500 blur-2xl"
			style="animation-delay: 2s;"
		></div>
	</div>

	<EditorNavigation
		simfileID={committedSimfileID}
		{isPreviewing}
		{hasSimfile}
		{currentWorkspace}
		{availableWorkspaces}
		onNewFile={newFile}
		onImportFile={importFile}
		onImportFolder={importFolder}
		onExportFile={exportFile}
		onShowDTXSwitcher={showDTXSwitcher}
		onShowWorkspaceManager={showWorkspaceManager}
		onShowSoundLibraryModal={() => (showSoundLibraryModal = true)}
		onRefreshSoundLibraryLinks={refreshSoundLibraryLinks}
		onShowWorkspaceExporter={showWorkspaceExporter}
		onShowDifficultyModal={() => (showDifficultyModal = true)}
	/>

	<!-- Main content area - change to flex column on small screens, row on larger screens -->
	<div class="row-span-1 flex flex-col 2xl:flex-row">
		<!-- Editor Tabs Component -->
		<EditorTabs
			bind:currentTab
			bind:isTabsCollapsed
			{isPreviewing}
			isEditorReady={$sessionState.ready && !$sessionState.loading}
			simfileID={committedSimfileID}
			{hasSimfile}
			onTabChange={() => {}}
			onToggleCollapsed={() => (isTabsCollapsed = !isTabsCollapsed)}
		/>

		<!-- Center game component - expanded to fill remaining space -->
		<div class="flex w-full justify-center p-5 2xl:w-[75%]">
			<Main {phaserRef} />
		</div>
	</div>
</div>

<!-- Editor Tips Component -->
<EditorTips bind:showTips />

<!-- Difficulty Selection Modal -->
<DifficultyModal
	show={showDifficultyModal}
	{availableLevels}
	onSwitchLevel={(level) => {
		// Difficulty selection is a newer chart intent even though sessionWrite
		// suppresses the foreign-write subscription for its own loading edge.
		chartSeq++;
		return sessionWrite(() => editorSession.switchDifficulty(String(level)))
			.then(() => (showDifficultyModal = false))
			.catch(() => toastStore.error({ title: 'Failed to switch chart', duration: 3000 }));
	}}
	onClose={() => (showDifficultyModal = false)}
/>

<!-- Sound Library Management Modal -->
<SoundLibraryModal
	show={showSoundLibraryModal}
	onClose={() => (showSoundLibraryModal = false)}
	onImportResult={(message) => {
		importResultMessage = message;
		showImportResultModal = true;
	}}
/>

<!-- Import Result Modal -->
<Modal bind:open={showImportResultModal} title="Import Result">
	<p class="whitespace-pre-line text-gray-700">{importResultMessage}</p>
</Modal>

<!-- Refresh Result Modal -->
<Modal bind:open={showRefreshResultModal} title="Refresh Result">
	<p class="whitespace-pre-line text-gray-700">{refreshResultMessage}</p>
</Modal>

<!-- Import Error Modal -->
<Modal bind:open={showImportErrorModal} title="Import Error">
	<p class="text-gray-700">{importErrorMessage}</p>
</Modal>

<!-- Workspace DTX Switcher Modal -->
<DTXSwitcherModal bind:show={showDTXSwitchModal} />

<!-- New File Confirmation Modal -->
<NewFileModal
	bind:show={showNewFileModal}
	onConfirm={createNewFile}
	onCancel={() => (showNewFileModal = false)}
/>

<!-- Workspace Manager Modal -->
<WorkspaceManagerModal
	show={showWorkspaceSwitchModal}
	onSwitchToWorkspace={switchToWorkspace}
	onClose={() => (showWorkspaceSwitchModal = false)}
/>

<!-- Export Workspace Modal -->
<ExportWorkspaceModal
	show={showExportWorkspaceModal}
	onClose={() => (showExportWorkspaceModal = false)}
/>
