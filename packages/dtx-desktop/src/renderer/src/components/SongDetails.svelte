<script lang="ts">
	import { Music, X, Link, Search, Upload } from '@lucide/svelte';
	import { _ } from 'svelte-i18n';
	import { get } from 'svelte/store';
	import { workspaceStore, type TreeNode } from '$lib/stores/workspaceStore';
	import {
		pendingDeviceLinkStore,
		pendingDeviceLinkKey
	} from '$lib/stores/pendingDeviceLinkStore';
	import { settingsStore } from '$lib/stores/settingsStore';
	import { editorMappingStore } from '$lib/stores/editorMappingStore';
	import { authStore } from '$lib/stores/authStore';
	import { simFileStore } from '$lib/stores/simFileStore';
	import { catalogModelsWithLinkageCache, catalogRecordLabel } from '$lib/lib/catalogRecord';
	import { linkageCacheService } from '$lib/services/linkageCacheService';
	import { ChartDetail } from '@dtx/common/components';
	import { isValidDtxFile } from '@dtx/common';
	import type { SimfileModel, SimfileDtxFile } from '@dtx/common';
	import { onDestroy, onMount, untrack } from 'svelte';
	import dayjs from 'dayjs';
	import CloudSongAutocomplete from '$lib/components/CloudSongAutocomplete.svelte';
	import { simFileService } from '$lib/services/simFileService';
	import { desktopHost } from '$lib/services/desktopHost';
	import type {
		DtxParseResult,
		SimfileDriveBackupInfo,
		UpdateSimfileRecordInput
	} from '$lib/lib/generated/native-api-contracts';
	import {
		isCatalogRecordMissingError,
		isDefinitiveCatalogOwnershipError,
		linkingService,
		parseDriveFolderIdOrUrl,
		tryBeginLinkOperation
	} from '$lib/services/linkingService';
	import { workspaceService } from '$lib/services/workspaceService';
	import { googleDriveService, type DriveUploadOutcome } from '$lib/services/googleDriveService';
	import {
		getActiveGoogleDriveOperationForSimfile,
		googleDriveStore
	} from '$lib/stores/googleDriveStore';
	import GoogleDriveUploadStatus from '$lib/components/GoogleDriveUploadStatus.svelte';
	import SimfilePublicationPanel from '$lib/components/SimfilePublicationPanel.svelte';
	import LocalAssetFilesSection from '$lib/components/LocalAssetFilesSection.svelte';
	import {
		getPrimaryOutcomeKey,
		getLocalSongActionKey,
		withoutMapKey,
		beginLocalSongAction as beginLocalSongActionInMap,
		finishLocalSongAction as finishLocalSongActionInMap,
		isSelectionCurrent,
		computeDriveFieldMerge,
		getCachedDisplayId,
		planManualFolderLink,
		shouldSkipAutoPopulate,
		type LocalSongAction
	} from '$lib/services/songDetailsActions';

	interface Props {
		song: TreeNode;
	}

	type ListFilesResponse = {
		files: AssetFile[];
		error?: string;
	};

	type CloudSong = {
		id: string;
		title: string;
		artist: string;
		bpm?: number;
		isPublished: boolean;
	};

	type ExportSongResult = {
		success: boolean;
		zipPath?: string;
		filesCount?: number;
		error?: string;
	};

	type KeyedDriveOutcome = {
		simfileId: string;
		result: DriveUploadOutcome;
	};

	type PrimarySaveSuccess = {
		simfileId: string;
	};

	type TimedPrimaryError = {
		id: number;
		message: string;
	};

	type AssetFile = {
		fileName: string;
		size: number;
		lastModified: string;
		key: string;
	};

	type LoadAssetFilesResult = {
		success: boolean;
		data?: AssetFile[];
		error?: string;
	};

	let { song }: Props = $props();

	// State for local files
	let localFiles = $state.raw<Pick<File, 'name' | 'size' | 'lastModified'>[]>([]);
	let isLoadingFiles = $state(false);
	let fileLoadError = $state<string | null>(null);

	const handleClose = () => {
		workspaceStore.closeSongDetails();
	};

	const handleOpenEditor = () => {
		// Navigate to editor page for this song
		let simFileId: string;

		if (song.linkedSimFileId) {
			// Use the linked simFileId if available
			simFileId = song.linkedSimFileId;
		} else {
			// For unlinked songs, use the folder name as simFileId
			simFileId = song.name || 'new-song';
		}

		// Store the mapping of simFileId to song folder path and song name
		if (song.path) {
			const songName = song.songTitle || song.name || 'Unknown Song';
			editorMappingStore.setMappingWithMetadata(simFileId, song.path, songName);
		}

		const editorPath = `editor/${encodeURIComponent(simFileId)}`;

		// Close the song details first
		workspaceStore.closeSongDetails();

		// Use the router to navigate to the editor
		window.location.hash = `#${editorPath}`;

		// Manually trigger hashchange event to ensure route handler picks it up
		window.dispatchEvent(new HashChangeEvent('hashchange'));
	};

	// A selection only needs directory metadata. Uploads and the editor read
	// the actual files separately, by path, when the user requests them.
	let listingGeneration = 0;
	const songPath = $derived(song.path);
	const loadLocalFiles = async () => {
		const path = songPath;
		const generation = ++listingGeneration;
		localFiles = [];
		fileLoadError = null;
		isLoadingFiles = !!path;
		if (!path) return;

		try {
			const result = await desktopHost.listFiles<ListFilesResponse>(path);
			if (generation !== listingGeneration) return;
			if (result.error) throw new Error(result.error);

			localFiles = result.files
				.filter((file) => isValidDtxFile(file.fileName))
				.map(({ fileName, size, lastModified }) => ({
					name: fileName,
					size,
					lastModified: new Date(lastModified).getTime()
				}));
		} catch (error) {
			if (generation !== listingGeneration) return;
			fileLoadError = error instanceof Error ? error.message : 'Failed to load files';
		} finally {
			if (generation === listingGeneration) isLoadingFiles = false;
		}
	};

	$effect(() => {
		void loadLocalFiles();
		return () => {
			listingGeneration++;
		};
	});

	// State for parsed local DTX data (generated native contract). The path is
	// tracked separately so a late parse from a previously selected song cannot
	// be saved under the current song's folder.
	let parsedLocalData = $state<Partial<DtxParseResult>>({});
	let parsedPath: string | null = null;
	let parseGeneration = 0;
	let pendingParse: { path: string; generation: number; promise: Promise<void> } | null = null;
	let parseFailure: { path: string; message: string } | null = null;

	// State for the Save (create) flow
	let uploadErrorsBySong = $state<Map<string, TimedPrimaryError>>(new Map());
	let displayIdAutoPopulateError = $state<string | null>(null);
	let autoPopulatedDisplayId = $state<{ path: string; value: number } | null>(null);
	const autoPopulatedForPaths = new Map<string, number>();
	const autoPopulateInFlightPaths = new Set<string>();
	// Next-displayId suggestions are per-account catalog values; tracks the
	// owner the suggestion cache was filled under so a switch can drop it.
	let autoPopulateOwnerId = '';

	// Reactive form values that mirror the ChartDetail component's state
	let displayId = $state(0);
	let publishDate = $state('');
	let downloadUrl = $state('');
	let videoPreviewUrl = $state('');

	// Autocomplete popup state
	let showAutocomplete = $state(false);
	let autocompletePosition = $state({ top: 0, left: 0, width: 0 });

	// Linking state
	let linkingError = $state<string | null>(null);
	let disposed = false;
	onDestroy(() => {
		disposed = true;
	});

	// Update state
	let updateErrorsBySong = $state<Map<string, TimedPrimaryError>>(new Map());

	// Export state
	let isExporting = $state(false);
	let exportError = $state<string | null>(null);
	let exportSuccess = $state(false);
	let exportedFilePath = $state<string | null>(null);
	let localSongActions = $state<Map<string, LocalSongAction>>(new Map());
	let driveOutcome = $state<KeyedDriveOutcome | undefined>();
	let primarySaveSuccess = $state<PrimarySaveSuccess | undefined>();
	let selectedSongPath = $state('');
	let selectionGeneration = 0;
	let primaryOutcomeSequence = 0;
	// Authenticated owner for this details view: outcome/action keys are
	// scoped by it so a delayed account-A outcome can never surface under
	// account B on the same workspace path or simfile id.
	const currentOwnerId = $derived($authStore.user?.id ? String($authStore.user.id) : '');
	// Async commit boundaries read the live stores directly: `$derived`
	// values go inert on unmount and may retain a stale owner/workspace.
	const liveOwnerId = (): string => String(get(authStore).user?.id ?? '');
	const liveWorkspacePath = (): string => get(workspaceStore).path || '';
	const isScopeLive = (ownerId: string, workspacePath: string): boolean =>
		liveOwnerId() === ownerId && liveWorkspacePath() === workspacePath;
	const currentSimfileId = $derived(song.linkedSimFileId || undefined);
	const currentPrimaryOutcomeKey = $derived(
		getPrimaryOutcomeKey(song, $workspaceStore.path || '', currentOwnerId)
	);
	const uploadError = $derived(uploadErrorsBySong.get(currentPrimaryOutcomeKey)?.message ?? null);
	const updateError = $derived(updateErrorsBySong.get(currentPrimaryOutcomeKey)?.message ?? null);
	const currentLocalSongActionKey = $derived(
		getLocalSongActionKey(song, $workspaceStore.path || '', currentOwnerId)
	);
	const currentLocalSongAction = $derived(localSongActions.get(currentLocalSongActionKey));
	const isLinking = $derived(currentLocalSongAction?.kind === 'link');
	// Only actions keyed to the CURRENT owner block a new link: action keys
	// are `owner:{id}\0…`, so a delayed account-B link must not freeze this
	// owner's manual-link UI (and vice versa).
	const isAnyLinking = $derived(
		[...localSongActions.entries()].some(
			([key, action]) =>
				action.kind === 'link' &&
				key.startsWith(`owner:${currentOwnerId}${String.fromCharCode(0)}`)
		)
	);
	const isUploading = $derived(currentLocalSongAction?.kind === 'create');
	const isUpdating = $derived(currentLocalSongAction?.kind === 'update');
	const isBackupActionInProgress = $derived(currentLocalSongAction?.kind === 'backup');
	const isDriveActionInProgress = $derived(currentLocalSongAction?.kind === 'drive');
	const currentDriveOperation = $derived(
		getActiveGoogleDriveOperationForSimfile($googleDriveStore, currentSimfileId)
	);
	const visibilityDisabled = $derived(
		isUpdating || isDriveActionInProgress || !!currentDriveOperation
	);
	const currentDriveOutcome = $derived(
		driveOutcome?.simfileId === currentSimfileId ? driveOutcome : undefined
	);
	const currentPrimarySaveSuccess = $derived(
		primarySaveSuccess?.simfileId === currentSimfileId ? primarySaveSuccess : undefined
	);

	const beginLocalSongAction = (
		key: string,
		kind: LocalSongAction['kind']
	): LocalSongAction | undefined => {
		const result = beginLocalSongActionInMap(localSongActions, key, kind);
		if (!result) return undefined;
		localSongActions = result.actions;
		return result.action;
	};

	const finishLocalSongAction = (key: string, action: LocalSongAction): void => {
		localSongActions = finishLocalSongActionInMap(localSongActions, key, action);
	};

	const mergeSuccessfulDriveFields = (
		targetSong: TreeNode,
		targetPath: string,
		simfileId: string,
		outcome: DriveUploadOutcome
	): void => {
		const fields = computeDriveFieldMerge(outcome);
		if (!fields) return;

		if (targetSong.linkedSimFile && targetSong.linkedSimFileId === simfileId) {
			targetSong.linkedSimFile = {
				...targetSong.linkedSimFile,
				...fields
			};
		}
		workspaceStore.mergeGoogleDriveFields(targetPath, simfileId, fields);
	};

	// Drive backup (source-folder) state. The server association is read by
	// catalog id even when the local path is missing, so a stale/relink
	// state can be shown instead of silently implying "unlinked".
	// A server record created moments ago whose device-link write failed:
	// retrying the create would duplicate the record, so recovery re-links
	// THIS id instead (see handleRetryPendingDeviceLink). Entries live in a
	// module-level store keyed by owner + workspace + song path: they survive
	// this component unmounting, several songs can be pending at once, and an
	// account/workspace switch hides (never executes) another scope's entry.
	const currentWorkspacePath = $derived($workspaceStore.path || '');
	const pendingDeviceLink = $derived(
		$pendingDeviceLinkStore.get(
			pendingDeviceLinkKey(currentOwnerId, currentWorkspacePath, song.path)
		)
	);

	const recordPendingDeviceLink = (
		ownerId: string,
		workspacePath: string,
		path: string,
		simfileId: string,
		model: SimfileModel
	): void => {
		pendingDeviceLinkStore.set({
			ownerId,
			workspacePath,
			path,
			simfileId,
			model,
			error: null
		});
	};
	let driveBackup = $state<SimfileDriveBackupInfo | null>(null);
	let driveBackupKey = $state<string | null>(null);
	// Set ONLY when the lookup successfully confirmed there is no Drive
	// source (`null`). A failed lookup leaves this null: it must never be
	// mistaken for confirmed-null and bypass the server unlink.
	let driveBackupNullKey = $state<string | null>(null);
	// Set only when the definitive NOT_FOUND proof belongs to the current
	// backup scope; retention is impossible for a deleted catalog record.
	let driveBackupMissingKey = $state<string | null>(null);
	let driveBackupError = $state<string | null>(null);
	// Rejected user-action error (manual link/unlink), independent of the
	// status-fetch error above: a recovery lookup succeeding must not
	// wipe the rejection reason. Cleared by the next backup action or
	// by a song/scope change (different-key lookup / no-key branch).
	let backupActionError = $state<string | null>(null);
	// Keyed to the active fetch scope: a failed model fetch must surface a
	// retry state only for the song/owner/workspace/id that failed.
	let linkedModelErrorKey = $state<string | null>(null);
	let linkedModelRetrySeq = $state(0);
	let retainLocalOnUnlink = $state(false);
	let backupFetchToken = '';
	// Monotonic per-request sequence: a newer status lookup (new selection,
	// account, workspace, or A→B→A) supersedes any response still in flight,
	// so a stale null can never be recorded as confirmed-null.
	let statusRequestSeq = 0;
	// Bumped on return from the browser setup flow to force a fresh status
	// lookup: the effect's scope key does not change during setup, so
	// without this the panel would keep showing reconnect-required.
	let statusRefreshSeq = $state(0);
	// Set when the browser setup flow is opened; consumed by the focus
	// listener below so the refetch happens once, on return.
	let awaitingDriveSetupReturn = false;
	// Sequence of the lookup that successfully confirmed null. Confirmed-null
	// (and the direct-native unlink path) is only valid while no newer lookup
	// has started.
	let confirmedNullSeq = -1;
	// True while a status lookup is in flight (initial or replacement).
	// Unlink (either kind) is disabled+guarded until the fresh outcome
	// lands: a pending replacement must never fall back to stale state.
	let driveBackupLookupPending = $state(false);
	const backupCandidate = $derived(
		$workspaceStore.driveCandidates?.find((c) => c.path === song.path)
	);
	// Catalog models already loaded for this owner, plus v2 linkage-cache
	// cloudSongData as a fallback — confirmation surfaces label each
	// adopted record with its catalog id (plus title/artist when the
	// record is local) without a new fetch. The node's own linked model
	// is included so the current record labels even before the catalog
	// list contains it. The cache read itself is not reactive, so the
	// derived also depends on the Drive candidate stores and the link
	// mutation seq (same pattern as Workspace): any link write or
	// candidate change re-runs it and labels cannot stay stale.
	const catalogModelsById = $derived.by(() => {
		void $workspaceStore.driveCandidates;
		void $workspaceStore.driveRestoreCandidates;
		void $workspaceStore.driveLinkMutationSeq;
		const map = catalogModelsWithLinkageCache(
			$simFileStore.userSimFiles,
			linkageCacheService.getCache()
		);
		// The node's own linked model wins over catalog/cache entries so
		// the current record labels even before the catalog list has it.
		if (song.linkedSimFile) {
			map.set(String(song.linkedSimFile.id), song.linkedSimFile);
		}
		return map;
	});
	// Label for the CURRENT catalog record (relink/attach-to-current
	// confirmations all adopt this id).
	const currentRecordCatalogLabel = $derived(
		catalogRecordLabel(
			catalogModelsById,
			song.linkedSimFileId ? String(song.linkedSimFileId) : null
		)
	);
	// Label for the record a plain candidate "Link folder" would adopt:
	// the current record when linked, else the discovered server/v2 id.
	const backupLinkTargetCatalogLabel = $derived(
		catalogRecordLabel(
			catalogModelsById,
			song.linkedSimFileId
				? String(song.linkedSimFileId)
				: (backupCandidate?.linkedSimfileId ?? backupCandidate?.candidateSimfileId ?? null)
		)
	);
	// Scoped by initiating owner + workspace as well as path + simfile id:
	// a late response from account A must never render under account B when
	// the same song stays selected across a logout/login.
	const backupFetchCurrentKey = $derived(
		song.linkedSimFileId
			? `${currentOwnerId}\u0000${currentWorkspacePath}\u0000${song.path}\u0000${song.linkedSimFileId}`
			: null
	);
	// Action error wins over fetch error: it is the most recent outcome
	// of something the user just did on this song.
	const backupError = $derived(backupActionError ?? driveBackupError);
	// A completed status lookup confirmed this song's source is STALE, so a
	// manual folder link is an explicit relink replacement rather than a
	// first-time link.
	const isVerifiedStaleBackup = $derived(
		!!song.linkedSimFileId &&
			driveBackup?.status === 'STALE' &&
			backupFetchCurrentKey !== null &&
			driveBackupKey === backupFetchCurrentKey &&
			!driveBackupLookupPending
	);

	// Awaited: manual links and update re-persists must not present as
	// durably saved until the native device-link write actually succeeds.
	// The write is CONDITIONAL on the device entry still equalling
	// `expectedCurrentSimfileId` (the association the caller believes is
	// current): a newer explicit link landing while this write was in
	// flight resolves 'changed', is preserved natively, and is reported
	// distinctly instead of being silently overwritten. Resolves 'set' |
	// 'changed' | 'failed'.
	// The expected scope is captured by the caller before its awaited work
	// (defaults: the scope at persist entry) and enforced natively against
	// the derived AuthState/WorkspaceRootState. The post-await revalidation
	// covers a switch landing while the write was in flight: even a write
	// that landed under the expected scope reports failure once the current
	// scope differs, so callers make no UI/store updates under the new
	// scope.
	const persistSongLink = async (
		path: string,
		simfileId: string,
		expectedCurrentSimfileId: string | null,
		expectedOwnerId: string = currentOwnerId,
		expectedWorkspacePath: string = currentWorkspacePath
	): Promise<'set' | 'changed' | 'failed'> => {
		let status: string;
		try {
			status = await desktopHost.setWorkspaceSongLinkIfValue(
				path,
				simfileId,
				expectedCurrentSimfileId,
				expectedOwnerId,
				expectedWorkspacePath
			);
		} catch (error) {
			console.warn('Failed to persist device song link:', error);
			return 'failed';
		}
		if (!isScopeLive(expectedOwnerId, expectedWorkspacePath)) {
			return 'failed';
		}
		if (status === 'changed') return 'changed';
		return status === 'set' ? 'set' : 'failed';
	};

	type CreatedLinkPersistResult = 'set' | 'changed' | 'failed' | 'busy';

	// Newly created records may lose a race with a restore/confirmation that
	// lands while their server request is in flight. Their device write is
	// therefore retain-only: 'changed' means another association exists and
	// must be preserved rather than treated as a retryable write failure.
	// The retain-only native write AND the caller's store/selection commit
	// run under the shared per-path link-operation guard (same one
	// confirm/unlink/resolve and the update/manual-link flows use), so no
	// competing same-path link operation can interleave between them.
	// 'busy' means another operation holds the path: nothing was written
	// and callers treat it exactly like a retryable persist failure —
	// post-create flows keep the created id through pending recovery.
	const persistCreatedSongLink = async (
		path: string,
		simfileId: string,
		expectedOwnerId: string,
		expectedWorkspacePath: string,
		commit?: () => void
	): Promise<CreatedLinkPersistResult> => {
		const release = tryBeginLinkOperation(path);
		if (!release) return 'busy';
		const differentLiveLinkExists = (): boolean => {
			const existing = currentLinkedSimfileIdForPath(path);
			return !!existing && existing !== simfileId;
		};
		try {
			// Read-only discovery can restore a server link in memory without
			// writing native song_links, so the conditional native write cannot
			// see it. Recheck the live association before persisting the created id.
			if (isScopeLive(expectedOwnerId, expectedWorkspacePath) && differentLiveLinkExists()) {
				return 'changed';
			}
			let status: string;
			try {
				status = await desktopHost.setWorkspaceSongLinkIfCurrent(
					path,
					simfileId,
					expectedOwnerId,
					expectedWorkspacePath
				);
			} catch (error) {
				console.warn('Failed to persist created device song link:', error);
				return 'failed';
			}
			if (!isScopeLive(expectedOwnerId, expectedWorkspacePath)) {
				// A conflict belongs to the initiating scope too; keep it out of
				// the new scope's UI and retain the created id for scoped recovery.
				return 'failed';
			}
			if (status === 'changed') return 'changed';
			if (status !== 'set') return 'failed';
			// Native persisted the created id: discovery that restored a
			// different id in memory while the write was in flight is
			// reconciled by the commit below, since the device holds this id.
			// The workspace/store/selection commit runs while the guard is
			// still held: synchronous, so it cannot be interleaved.
			commit?.();
			return 'set';
		} finally {
			release();
		}
	};

	const createdRecordConflictMessage = (
		createdSimfileId: string,
		preservedSimfileId: string | null
	): string =>
		`Song saved on the server as simfile ${createdSimfileId}, but this device now has a different link${
			preservedSimfileId ? ` (simfile ${preservedSimfileId})` : ''
		}. That link was preserved; the new record was not linked on this device.`;

	// Recovery for a just-created record whose device-link write failed:
	// retry ONLY the native persist for the already-created id (never a
	// second server create), then mark the node linked.
	const handleRetryPendingDeviceLink = async (): Promise<void> => {
		const pending = pendingDeviceLink;
		if (!pending) return;
		// Execute recovery only in the scope that created the record: after
		// an account/workspace switch this entry is hidden, and even a stale
		// click must never write the previous owner's id for the new owner.
		if (pending.ownerId !== currentOwnerId || pending.workspacePath !== currentWorkspacePath) {
			return;
		}
		const pendingKey = pendingDeviceLinkKey(
			pending.ownerId,
			pending.workspacePath,
			pending.path
		);
		const localActionKey = getLocalSongActionKey(song, pending.workspacePath, pending.ownerId);
		const localAction = beginLocalSongAction(localActionKey, 'create');
		if (!localAction) return;
		pendingDeviceLinkStore.setError(pendingKey, null);
		try {
			// 'busy' (a competing same-path link operation holds the guard)
			// lands in the same retryable-failure bucket as 'failed': the
			// pending entry is preserved and nothing was written.
			const persistResult = await persistCreatedSongLink(
				pending.path,
				pending.simfileId,
				pending.ownerId,
				pending.workspacePath,
				() => {
					workspaceStore.linkSimFileToFolder(pending.path, pending.model);
					pendingDeviceLinkStore.clear(pendingKey);
					if (song.path === pending.path) {
						song = {
							...song,
							linkedSimFileId: pending.simfileId,
							linkedSimFile: pending.model
						};
						primarySaveSuccess = { simfileId: pending.simfileId };
						uploadErrorsBySong = withoutMapKey(
							uploadErrorsBySong,
							getPrimaryOutcomeKey(song, pending.workspacePath, pending.ownerId)
						);
					}
				}
			);
			// Scope switched while the persist was in flight: leave the
			// pending entry intact for its own scope (never clear it, never
			// apply its model to the new scope's tree/selection here).
			if (
				pending.ownerId !== currentOwnerId ||
				pending.workspacePath !== currentWorkspacePath
			) {
				return;
			}
			if (persistResult === 'changed') {
				pendingDeviceLinkStore.setError(
					pendingKey,
					createdRecordConflictMessage(
						pending.simfileId,
						currentLinkedSimfileIdForPath(pending.path)
					)
				);
				return;
			}
			if (persistResult !== 'set') {
				pendingDeviceLinkStore.setError(
					pendingKey,
					'The link on this device could not be saved. Try again.'
				);
				return;
			}
		} finally {
			finishLocalSongAction(localActionKey, localAction);
		}
	};

	$effect(() => {
		const key = backupFetchCurrentKey;
		const simfileId = song.linkedSimFileId ? String(song.linkedSimFileId) : null;
		const path = song.path;
		if (!key || !simfileId || !$authStore.isAuthenticated) {
			// Invalidate any in-flight lookup before clearing the panel.
			statusRequestSeq += 1;
			confirmedNullSeq = -1;
			driveBackupLookupPending = false;
			driveBackup = null;
			driveBackupKey = null;
			driveBackupNullKey = null;
			driveBackupMissingKey = null;
			driveBackupError = null;
			backupActionError = null;
			linkedModelErrorKey = null;
			return;
		}
		// Fetch token = song/scope key PLUS the current request generation.
		// The token stored below is for the ACTIVE (incremented) generation,
		// so a same-key effect re-run does not start a redundant lookup.
		// A batch confirmation can create this song's server association
		// behind the panel's back (its confirmed-null must not survive):
		// the store mutation seq folds into the token so it refetches.
		const mutationSeq = $workspaceStore.driveLinkMutationSeq ?? 0;
		// Same song/scope key as the last started lookup: this run is a
		// refetch (mutation, setup-return, or failed-action recovery),
		// not a selection change.
		const sameKeyRefetch = backupFetchToken.startsWith(`${key}\u0000`);
		const fetchToken = `${key}\u0000${statusRequestSeq}\u0000${statusRefreshSeq}\u0000${mutationSeq}\u0000${linkedModelRetrySeq}`;
		if (backupFetchToken === fetchToken) return;
		const requestSeq = ++statusRequestSeq;
		backupFetchToken = `${key}\u0000${requestSeq}\u0000${statusRefreshSeq}\u0000${mutationSeq}\u0000${linkedModelRetrySeq}`;
		// A replacement lookup supersedes any previously confirmed null:
		// direct-native unlink stays disabled until the fresh lookup
		// confirms null again.
		driveBackupNullKey = null;
		confirmedNullSeq = -1;
		driveBackupLookupPending = true;
		// A lookup for a different song/scope supersedes any previous
		// error: never show the prior selection's error while it is
		// pending. A same-key refetch keeps the last fetch error until
		// the fresh outcome below replaces it; the action error is
		// independent and survives refetches either way.
		if (!sameKeyRefetch) {
			driveBackupError = null;
			backupActionError = null;
			driveBackupMissingKey = null;
		}
		// Initiating scope: every commit below is discarded when the
		// owner/workspace changed while the request was in flight.
		const requestOwnerId = currentOwnerId;
		const requestWorkspacePath = currentWorkspacePath;
		const stillScoped = () =>
			statusRequestSeq === requestSeq &&
			currentOwnerId === requestOwnerId &&
			currentWorkspacePath === requestWorkspacePath &&
			song.path === path &&
			currentLinkedSimfileIdForPath(path) === simfileId;
		void (async () => {
			try {
				const info = await desktopHost.simfileDriveBackup(simfileId);
				if (!stillScoped()) return;
				driveBackupLookupPending = false;
				driveBackup = info;
				driveBackupKey = key;
				driveBackupNullKey = info === null ? key : null;
				confirmedNullSeq = info === null ? requestSeq : -1;
				driveBackupMissingKey = null;
				driveBackupError = null;
			} catch (error) {
				if (!stillScoped()) return;
				if (isDefinitiveCatalogOwnershipError(error)) {
					// Non-owned or deleted catalog record: no server Drive source
					// exists for this caller, so only the device link can be removed.
					driveBackupLookupPending = false;
					driveBackup = null;
					driveBackupKey = key;
					driveBackupNullKey = key;
					confirmedNullSeq = requestSeq;
					driveBackupMissingKey = isCatalogRecordMissingError(error) ? key : null;
					driveBackupError = null;
					return;
				}
				console.warn('Failed to load Drive backup status:', error);
				driveBackupLookupPending = false;
				driveBackup = null;
				driveBackupKey = key;
				driveBackupNullKey = null;
				confirmedNullSeq = -1;
				driveBackupMissingKey = null;
				driveBackupError =
					'Could not verify Drive backup status. Unlinking will be verified with the server.';
			}
		})();
		// ID-only device link (no fetched model yet): load display data.
		if (!song.linkedSimFile) {
			linkedModelErrorKey = null;
			void (async () => {
				try {
					const result = await desktopHost.fetchCloudSong(simfileId);
					if (!stillScoped()) return;
					if (result.success && result.cloudSongData) {
						// A fresher model for this same link can arrive while the
						// fallback fetch is in flight; never overwrite it with
						// this older response.
						if (song.linkedSimFile) return;
						const liveNode = liveLinkedNodeForPath(path);
						if (
							!liveNode ||
							String(liveNode.linkedSimFileId ?? '') !== simfileId ||
							liveNode.linkedSimFile
						) {
							return;
						}
						const model = result.cloudSongData as SimfileModel;
						song = { ...song, linkedSimFile: model };
						workspaceStore.setLinkedSimFileModel(path, simfileId, model);
					} else {
						linkedModelErrorKey = key;
					}
				} catch (error) {
					if (!stillScoped()) return;
					console.warn('Failed to load linked cloud song:', error);
					linkedModelErrorKey = key;
				}
			})();
		}
	});

	const handleRetryLinkedModel = (): void => {
		linkedModelErrorKey = null;
		linkedModelRetrySeq += 1;
	};

	const handleBackupUnlink = async (): Promise<void> => {
		const targetPath = song.path;
		const simfileId = song.linkedSimFileId ? String(song.linkedSimFileId) : null;
		if (!targetPath || !simfileId) return;
		// Pending (replacement) lookup: no unlink of either kind until the
		// fresh outcome lands and re-enables the control.
		if (driveBackupLookupPending) return;
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		// Song-switch generation: A→B→A during the unlink must not clear or
		// error the newly selected song's status panel.
		const selectionToken = selectionGeneration;
		const selectionStillCurrent = () =>
			selectionGeneration === selectionToken &&
			song.path === targetPath &&
			String(song.linkedSimFileId) === simfileId;
		// Server successfully confirmed there is no Drive source for this
		// record (completed fetch returned null): the link is known R2-only,
		// so removal is a direct native remove with no server unlink needed.
		// A failed lookup is NOT confirmed-null and must take the server path.
		const localOnly =
			driveBackup === null &&
			backupFetchCurrentKey !== null &&
			driveBackupNullKey === backupFetchCurrentKey &&
			// ...and the null must belong to the ACTIVE lookup generation: a
			// pending replacement blocks the direct-native path immediately.
			confirmedNullSeq === statusRequestSeq;
		const localActionKey = getLocalSongActionKey(song, workspaceAtStart, ownerAtStart);
		const localAction = beginLocalSongAction(localActionKey, 'backup');
		if (!localAction) return;
		driveBackupError = null;
		backupActionError = null;
		try {
			const outcome = await linkingService.unlinkDriveFolder(
				{ path: targetPath, linkedSimFileId: simfileId },
				{
					retainLocal: retainLocalOnUnlink,
					localOnly,
					catalogRecordMissing:
						backupFetchCurrentKey !== null &&
						driveBackupMissingKey === backupFetchCurrentKey
				}
			);
			// Scope or selection switched while the unlink was in flight:
			// apply nothing (no error banner, no status/selection change)
			// under the new owner, workspace, or song.
			if (
				outcome === 'stale' ||
				currentOwnerId !== ownerAtStart ||
				currentWorkspacePath !== workspaceAtStart ||
				!selectionStillCurrent()
			) {
				return;
			}
			if (outcome === 'missing-record') {
				backupActionError =
					'The cloud catalog record no longer exists, so its catalog link cannot be retained. Turn off the R2-only retention option and unlink again to remove this device’s link.';
				return;
			}
			if (outcome === 'busy') {
				// A batch/single confirmation for this song is in flight
				// (shared operation guard): nothing was unlinked on either
				// store. Keep the selection and say so visibly.
				backupActionError =
					'Another Drive backup action for this song is already in progress. Wait for it to finish, then try again.';
				return;
			}
			if (outcome === 'server-failed') {
				backupActionError = 'Drive backup unlink failed on the server. Your link was kept.';
				return;
			}
			if (outcome === 'device-failed') {
				backupActionError = localOnly
					? 'This device’s link could not be removed. Nothing was changed on the server.'
					: 'The Drive backup was removed, but this device’s link could not be updated.';
				return;
			}
			driveBackupMissingKey = null;
			driveBackup = null;
			// Clear the selected song ONLY for removed/absent outcomes, and
			// only when it still points at the unlinked id: 'changed' (new
			// association mid-request) and 'retained' (explicit R2-only
			// choice) both preserve the selection.
			if (
				(outcome === 'removed' || outcome === 'absent') &&
				song.path === targetPath &&
				String(song.linkedSimFileId) === simfileId
			) {
				song = { ...song, linkedSimFileId: null, linkedSimFile: null };
			}
		} finally {
			finishLocalSongAction(localActionKey, localAction);
		}
	};

	const runBackupAction = async (action: () => Promise<boolean>): Promise<boolean> => {
		const targetPath = song.path;
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		const selectionToken = selectionGeneration;
		const localActionKey = getLocalSongActionKey(song, workspaceAtStart, ownerAtStart);
		const localAction = beginLocalSongAction(localActionKey, 'backup');
		if (!localAction) return false;
		// Supersede any pending status read: its pre-mutation response must
		// not land after the mutation and overwrite the new state (a delayed
		// null would otherwise be recorded as confirmed-null and send the
		// next unlink down the local-only path, leaving the server link).
		statusRequestSeq += 1;
		confirmedNullSeq = -1;
		driveBackupLookupPending = false;
		driveBackupError = null;
		backupActionError = null;
		const selectionStillCurrent = () =>
			selectionGeneration === selectionToken &&
			song.path === targetPath &&
			currentOwnerId === ownerAtStart &&
			currentWorkspacePath === workspaceAtStart;
		try {
			const ok = await action();
			// The superseded lookup above never lands, and statusRequestSeq
			// is not reactive — without a reactive bump the effect would
			// not rerun and the panel would stay stuck (no key, no unlink
			// control) even though the song is still linked. Restart the
			// lookup on failure; success refetches via the mutation seq.
			if (!ok && selectionStillCurrent()) statusRefreshSeq += 1;
			return ok;
		} catch (error) {
			// A late failure must not leak onto a newly selected song or a
			// new owner/workspace: only the initiating selection shows it.
			if (selectionStillCurrent()) {
				backupActionError =
					error instanceof Error ? error.message : 'Drive backup action failed';
				// Same recovery as the false path: restart the lookup the
				// supersede above discarded. The action error is kept
				// independently of that lookup's outcome (see
				// backupActionError).
				statusRefreshSeq += 1;
			}
			return false;
		} finally {
			finishLocalSongAction(localActionKey, localAction);
		}
	};

	const handleBackupLinkToFolder = (
		folderId: string | null,
		options: { replaceIntent?: boolean } = {}
	): void => {
		const candidate = backupCandidate;
		const simfileId = song.linkedSimFileId ? String(song.linkedSimFileId) : null;
		// Selected-record links (ambiguous choices, manual folder ID) need
		// no discovery candidate: the current record's id is the target.
		if (!folderId || (!candidate && !simfileId)) return;
		const targetPath = song.path;
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		// Song-switch generation: A→B→A within one request must not pass
		// the value-only path/owner/workspace checks below.
		const selectionToken = selectionGeneration;
		// Captured BEFORE runBackupAction supersedes the pending status read:
		// otherwise the wrapper clears driveBackupLookupPending and this check
		// would always pass. Replacement permission belongs to a completed
		// status lookup for THIS selected record, and only to an explicit
		// relink action. An ordinary link (or a relink clicked before the
		// current lookup completed) sends false: the server may reject an
		// existing source, but it must never overwrite it on a stale
		// permission snapshot.
		const replacePermitted =
			!!simfileId &&
			options.replaceIntent === true &&
			driveBackup !== null &&
			backupFetchCurrentKey !== null &&
			driveBackupKey === backupFetchCurrentKey &&
			!driveBackupLookupPending;
		void runBackupAction(async () => {
			// Relink/replace uses the known catalog id explicitly; a plain
			// candidate confirm uses the server/v2 candidate id. When this
			// simfile already has a (stale) source, the user-confirmed relink
			// must carry explicit replacement intent or the server rejects it.
			const effective = simfileId
				? candidate
					? { ...candidate, linkedSimfileId: simfileId, candidateSimfileId: null }
					: {
							path: targetPath,
							name: song.name,
							status: 'UNIQUE',
							folderId,
							folderName: null,
							linkedSimfileId: simfileId,
							candidates: [],
							candidateSimfileId: null,
							conflictSimfileId: null
						}
				: candidate!;
			const ok = await linkingService.confirmCandidate(effective, folderId, {
				replace: replacePermitted,
				isCurrent: () =>
					selectionGeneration === selectionToken &&
					currentOwnerId === ownerAtStart &&
					currentWorkspacePath === workspaceAtStart &&
					song.path === targetPath
			});
			if (
				ok &&
				selectionGeneration === selectionToken &&
				song.path === targetPath &&
				currentOwnerId === ownerAtStart &&
				currentWorkspacePath === workspaceAtStart
			) {
				driveBackup = {
					simfileId: effective.linkedSimfileId ?? effective.candidateSimfileId ?? '',
					folderId,
					folderName: effective.folderName ?? candidate?.folderName ?? null,
					status: 'LINKED'
				};
				driveBackupKey = backupFetchCurrentKey;
				driveBackupNullKey = null;
			}
			return ok;
		});
	};

	// Ambiguous choice for an already-linked catalog record: confirm that
	// record against the explicitly picked folder, guarded against a
	// song/owner/workspace switch landing mid-flight.
	const handleLinkAmbiguousCandidate = (option: {
		folderId: string;
		folderName: string | null;
		linkedSimfileId: string | null;
	}): void => {
		const candidate = backupCandidate;
		if (!candidate || !option.linkedSimfileId) return;
		const targetPath = song.path;
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		const selectionToken = selectionGeneration;
		void runBackupAction(() =>
			linkingService.confirmCandidate(
				{
					...candidate,
					linkedSimfileId: option.linkedSimfileId,
					candidateSimfileId: null,
					folderName: option.folderName ?? candidate.folderName
				},
				option.folderId,
				{
					replace: false,
					isCurrent: () =>
						selectionGeneration === selectionToken &&
						currentOwnerId === ownerAtStart &&
						currentWorkspacePath === workspaceAtStart &&
						song.path === targetPath
				}
			)
		);
	};

	// The Display ID to create a record with: null when the owner typed none (0, or the
	// suggestion the form filled in), so the server assigns one.
	const typedDisplayIdForCreate = (): number | null => {
		const submitted = Number(displayId);
		const isSuggestion =
			autoPopulatedDisplayId?.path === song.path &&
			autoPopulatedDisplayId.value === submitted;
		return submitted === 0 || isSuggestion ? null : submitted;
	};

	const handleCreateLinkedDraftForFolder = (folderId: string | null): void => {
		if (!folderId || !song.path) return;
		// Already-created record awaiting device-link recovery (in this
		// owner/workspace scope): re-link it via the banner instead of
		// creating a duplicate draft.
		if (pendingDeviceLink) return;
		const targetPath = song.path;
		const ownerId = currentOwnerId;
		const workspacePath = currentWorkspacePath;
		void runBackupAction(async () => {
			await ensureParsedForCurrentSong(targetPath);
			// Guard immediately before the server create: the identity at
			// this point is the one the request executes under. A switch
			// during parsing aborts the create instead of creating the
			// record ambiguously (under either account); pending recovery
			// below is bound to this post-parse identity.
			const createOwnerId = currentOwnerId;
			const createWorkspacePath = currentWorkspacePath;
			if (createOwnerId !== ownerId || createWorkspacePath !== workspacePath) {
				throw new Error(scopeChangedDuringPrepareError);
			}
			if (currentLinkedSimfileIdForPath(targetPath)) {
				throw new Error(linkedDuringPrepareError);
			}
			const result = await desktopHost.createLinkedDraft(
				{
					title: String(song.songTitle || song.name || ''),
					artist: String(parsedLocalData.artist || ''),
					bpm: Number(parsedLocalData.bpm || 0),
					displayId: typedDisplayIdForCreate(),
					folderId,
					levels: Array.isArray(parsedLocalData.levels)
						? parsedLocalData.levels.map((level) => ({
								label: String(level.label || ''),
								level: Number(level.level || 0),
								fileName: String(level.fileName || '')
							}))
						: [],
					publishDate: String(publishDate),
					downloadUrl: String(downloadUrl),
					videoPreviewUrl: String(videoPreviewUrl)
				},
				createOwnerId
			);
			if (!result.success || !result.data) {
				const baseError = result.error || 'Failed to create linked draft';
				if (result.code === 'CONFLICT') {
					// The folder is already held by another owned simfile:
					// rediscover so its candidate state (and the existing
					// record) surfaces instead of a stale panel.
					if (
						createOwnerId === currentOwnerId &&
						createWorkspacePath === currentWorkspacePath &&
						song.path === targetPath
					) {
						workspaceService.refreshDriveLinks();
					}
					throw new Error(
						result.existingSimfileId
							? `${baseError} (simfile ${result.existingSimfileId})`
							: baseError
					);
				}
				throw new Error(baseError);
			}
			const model = result.data as unknown as SimfileModel;
			const newId = result.simfileId || String(model.id);
			// 'busy' (competing same-path link operation) lands in the same
			// retryable-failure bucket as 'failed': the created id is kept
			// for pending recovery — a retry re-links THIS record.
			const persistResult = await persistCreatedSongLink(
				targetPath,
				newId,
				createOwnerId,
				createWorkspacePath,
				() => {
					workspaceStore.linkSimFileToFolder(targetPath, model);
					if (song.path === targetPath) {
						song = { ...song, linkedSimFileId: newId, linkedSimFile: model };
						primarySaveSuccess = { simfileId: newId };
						driveBackup = {
							simfileId: newId,
							folderId,
							folderName: backupCandidate?.folderName ?? null,
							status: 'LINKED'
						};
						driveBackupNullKey = null;
					}
					workspaceStore.removeDriveCandidate(targetPath);
				}
			);
			if (persistResult === 'changed') {
				throw new Error(
					createdRecordConflictMessage(newId, currentLinkedSimfileIdForPath(targetPath))
				);
			}
			if (persistResult !== 'set') {
				// Keep the created id for recovery instead of throwing it
				// away: a retry must re-link this record, not create another.
				// Bound to the identity the server request actually used.
				recordPendingDeviceLink(
					createOwnerId,
					createWorkspacePath,
					targetPath,
					newId,
					model
				);
				return false;
			}
			return true;
		});
	};

	// Manual folder-ID/URL entry: validated with the same parser the API
	// accepts, then either relinked to the selected record (explicit
	// replace intent preserved inside handleBackupLinkToFolder), linked to
	// a discovered existing owned record when the folder matches one,
	// used to create a draft when no record exists yet, or opened in
	// Drive.
	let manualFolderInput = $state('');
	const manualFolderId = $derived(parseDriveFolderIdOrUrl(manualFolderInput));
	// What the manual link action will actually do: relink the current
	// record, link a discovered existing owned record, or create a draft.
	// The button label follows the plan so draft creation is never
	// presented as a plain "link".
	const manualLinkPlan = $derived(
		planManualFolderLink({
			linkedSimFileId: song.linkedSimFileId,
			candidate: backupCandidate,
			manualFolderId
		})
	);
	const manualLinkCreatesDraft = $derived(
		!!manualFolderId && manualLinkPlan.kind === 'createDraft'
	);

	const openDriveFolder = (folderIdInput: string): void => {
		const folderId = parseDriveFolderIdOrUrl(folderIdInput);
		if (!folderId) return;
		void desktopHost
			.openExternalUrl(`https://drive.google.com/drive/folders/${folderId}`)
			.catch((error) => {
				console.warn('Failed to open Drive backup folder:', error);
			});
	};

	const handleManualFolderLink = (): void => {
		if (!manualFolderId) return;
		// Save's "link that song first" message is done with once the owner does so.
		if (manualLinkPlan.kind !== 'relink') {
			uploadErrorsBySong = withoutMapKey(
				uploadErrorsBySong,
				getPrimaryOutcomeKey(song, currentWorkspacePath, currentOwnerId)
			);
		}
		switch (manualLinkPlan.kind) {
			case 'relink':
				// Explicit relink always grants replace intent;
				// handleBackupLinkToFolder still gates replacement on a
				// completed non-null current-key lookup (driveBackup set,
				// key matches backupFetchCurrentKey, no pending fetch).
				handleBackupLinkToFolder(manualFolderId, {
					replaceIntent: true
				});
				return;
			case 'linkUnique':
				// Matches the discovered UNIQUE candidate's owned record:
				// explicit existing-record link, not a new draft.
				handleBackupLinkToFolder(manualFolderId);
				return;
			case 'linkAmbiguous':
				handleLinkAmbiguousCandidate(manualLinkPlan.option);
				return;
			case 'createDraft':
				handleCreateLinkedDraftForFolder(manualFolderId);
		}
	};

	// Conflict resolution outcome is surfaced only for the scope/selection
	// that initiated it: 'changed' means a newer device association was
	// preserved mid-resolution (the conflict row stays for rediscovery),
	// 'failed'/'busy' get a visible reason, 'resolved' flows through the
	// store, and 'stale' belongs to a scope that already moved on.
	const handleResolveBackupConflict = async (useServerLink: boolean): Promise<void> => {
		const candidate = backupCandidate;
		if (!candidate) return;
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		const selectionToken = selectionGeneration;
		const targetPath = candidate.path;
		const result = await linkingService.resolveConflict(candidate, useServerLink);
		if (
			currentOwnerId !== ownerAtStart ||
			currentWorkspacePath !== workspaceAtStart ||
			selectionGeneration !== selectionToken ||
			song.path !== targetPath
		) {
			return;
		}
		if (result === 'resolved') {
			backupActionError = null;
		} else if (result === 'changed') {
			backupActionError =
				'This song’s link changed while resolving the conflict. The newer link was kept; check the current state and try again.';
		} else if (result === 'failed') {
			backupActionError = 'Could not save the resolved link on this device.';
		} else if (result === 'busy') {
			backupActionError =
				'Another Drive backup action for this song is already in progress. Wait for it to finish, then try again.';
		}
	};

	const handleOpenAccountDriveSettings = (): void => {
		awaitingDriveSetupReturn = true;
		void desktopHost.openAccountDriveSettings().catch((error) => {
			awaitingDriveSetupReturn = false;
			console.warn('Failed to open Drive backup settings:', error);
		});
	};

	// Returning from the web setup browser flow refetches this song's
	// status (the scope-keyed effect above would not re-run on its own).
	onMount(() => {
		const onFocus = () => {
			if (!awaitingDriveSetupReturn) return;
			awaitingDriveSetupReturn = false;
			statusRefreshSeq += 1;
		};
		window.addEventListener('focus', onFocus);
		return () => window.removeEventListener('focus', onFocus);
	});

	// Settings store subscription for export directory
	let currentSettings = $state({ exportDirectory: '~/Downloads' });
	const unsubscribeSettings = settingsStore.subscribe((settings) => {
		currentSettings = settings;
	});
	onDestroy(unsubscribeSettings);

	// Get all linked song IDs from workspace to exclude from search
	const getLinkedSongIds = $derived(() => {
		const workspaceState = $workspaceStore;
		const linkedIds: string[] = [];

		const collectLinkedIds = (nodes: typeof workspaceState.treeStructure) => {
			for (const node of nodes) {
				if (node.linkedSimFileId) {
					linkedIds.push(node.linkedSimFileId);
				}
				if (node.children.length > 0) {
					collectLinkedIds(node.children);
				}
			}
		};

		collectLinkedIds(workspaceState.treeStructure);
		return linkedIds;
	});

	// Custom asset file loader for desktop
	const loadAssetFilesForDesktop = async (simfileId: string): Promise<AssetFile[]> => {
		// For unlinked songs (no simfileId), return empty array - we only show local files
		if (!simfileId || simfileId === '' || simfileId === '0') {
			return [];
		}

		// For linked songs, fetch actual cloud files via IPC
		try {
			const result = await desktopHost.loadAssetFiles<LoadAssetFilesResult>(simfileId);
			if (!result.success) {
				console.error('Error loading cloud asset files:', result.error);
				return [];
			}
			return result.data ?? [];
		} catch (error) {
			console.error('Error loading cloud asset files:', error);
			return [];
		}
	};

	// Save for an unlinked song creates metadata only. A backup folder chosen in
	// the Drive backup panel creates a linked draft that carries the form's
	// publish fields; without one the song gets a catalog-only record. Neither
	// path uploads previews, and creation is never published (server default).
	// A typed folder that an owned saved record already holds creates nothing: the
	// owner links that record first, so Save cannot duplicate the song.
	const handleSaveNewSong = (): void => {
		if (!song.containsDtxFiles || song.linkedSimFile || song.linkedSimFileId) return;
		const outcomeKey = getPrimaryOutcomeKey(song, currentWorkspacePath, currentOwnerId);
		uploadErrorsBySong = withoutMapKey(uploadErrorsBySong, outcomeKey);
		if (!manualFolderId) {
			void createCatalogRecord();
			return;
		}
		if (manualLinkPlan.kind === 'createDraft') {
			handleCreateLinkedDraftForFolder(manualFolderId);
			return;
		}
		// Linking refills the form from the saved record, so the edits have to be typed again.
		uploadErrorsBySong = new Map(uploadErrorsBySong).set(outcomeKey, {
			id: ++primaryOutcomeSequence,
			message:
				'That Drive folder already belongs to a saved song. Press “Link by folder ID/URL” first, then enter your changes again.'
		});
	};

	const createCatalogRecord = async (): Promise<void> => {
		const targetSong = song;
		const targetPath = song.path;
		const workspacePath = $workspaceStore.path || '';
		const ownerId = currentOwnerId;
		const localActionKey = getLocalSongActionKey(targetSong, workspacePath, ownerId);
		const primaryOutcomeKey = getPrimaryOutcomeKey(targetSong, workspacePath, ownerId);
		// A previous attempt already created the server record and only its
		// device-link write failed: never create a second record — the
		// recovery banner re-links the existing id.
		if (pendingDeviceLinkStore.getFor(ownerId, workspacePath, targetPath)) {
			const outcome = {
				id: ++primaryOutcomeSequence,
				message:
					'This song was already saved on the server. Use “Link existing song on this device” instead of creating it again.'
			};
			uploadErrorsBySong = new Map(uploadErrorsBySong).set(primaryOutcomeKey, outcome);
			return;
		}
		const localAction = beginLocalSongAction(localActionKey, 'create');
		if (!localAction) return;
		const selectionToken = selectionGeneration;
		uploadErrorsBySong = withoutMapKey(uploadErrorsBySong, primaryOutcomeKey);
		driveOutcome = undefined;
		primarySaveSuccess = undefined;

		try {
			await ensureParsedForCurrentSong(targetPath);
			const displayIdForCreate = typedDisplayIdForCreate();
			// Guard immediately before the server create (after the parse await):
			// the identity at this point is the one the request executes under. A
			// switch during parsing aborts the create instead of creating the
			// record ambiguously (under either account); pending recovery below is
			// bound to this post-parse identity.
			const createOwnerId = currentOwnerId;
			const createWorkspacePath = currentWorkspacePath;
			if (createOwnerId !== ownerId || createWorkspacePath !== workspacePath) {
				throw new Error(scopeChangedDuringPrepareError);
			}
			if (currentLinkedSimfileIdForPath(targetPath)) {
				throw new Error(linkedDuringPrepareError);
			}
			const result = await desktopHost.createSimfileRecord({
				title: String(song.songTitle || song.name || ''),
				artist: String(parsedLocalData.artist || ''),
				bpm: Number(parsedLocalData.bpm || 0),
				displayId: displayIdForCreate,
				publishDate: String(publishDate),
				downloadUrl: String(downloadUrl),
				videoPreviewUrl: String(videoPreviewUrl),
				levels: Array.isArray(parsedLocalData.levels)
					? parsedLocalData.levels.map((level) => ({
							label: String(level.label || ''),
							level: Number(level.level || 0),
							fileName: String(level.fileName || '')
						}))
					: []
			});
			if (!result.success || !result.data) {
				throw new Error(result.error || 'Failed to create simfile record');
			}

			const linkedSimfile = result.data;
			const savedSimfileId = result.simfileId || String(result.data.id);
			// Persist the device link BEFORE marking anything linked. A write
			// failure keeps the created id for recovery (a retry must not create a
			// second record); a changed association is a conflict instead and is
			// never queued for retry. 'busy' (a competing same-path link operation
			// holds the guard) is the same retryable bucket.
			const persistResult = await persistCreatedSongLink(
				targetPath,
				savedSimfileId,
				createOwnerId,
				createWorkspacePath,
				() => {
					targetSong.linkedSimFileId = savedSimfileId;
					targetSong.linkedSimFile = linkedSimfile;
					workspaceStore.linkSimFileToFolder(targetPath, linkedSimfile);
					if (
						isSelectionCurrent({
							generation: selectionGeneration,
							token: selectionToken,
							currentPath: song.path,
							targetPath
						})
					) {
						song = { ...targetSong };
						primarySaveSuccess = { simfileId: savedSimfileId };
					}
				}
			);
			if (persistResult === 'changed') {
				// The preserved link switches this song into the linked branch, so
				// the notice goes to the backup panel, which shows in both branches.
				if (isScopeLive(ownerId, workspacePath) && song.path === targetPath) {
					backupActionError = createdRecordConflictMessage(
						savedSimfileId,
						currentLinkedSimfileIdForPath(targetPath)
					);
				}
				return;
			}
			if (persistResult !== 'set') {
				recordPendingDeviceLink(
					createOwnerId,
					createWorkspacePath,
					targetPath,
					savedSimfileId,
					linkedSimfile
				);
				throw new Error(
					'Song saved on the server, but the link on this device could not be saved.'
				);
			}
		} catch (error) {
			console.error('Error saving song:', error);
			// Every outcome — including a scope-change abort — stays bound to the
			// initiating owner/workspace: a notice keyed to the NEW scope would leak
			// account-A outcome data into account-B's UI.
			const uploadErrorOutcome = {
				id: ++primaryOutcomeSequence,
				message: error instanceof Error ? error.message : 'Failed to save song'
			};
			uploadErrorsBySong = new Map(uploadErrorsBySong).set(
				primaryOutcomeKey,
				uploadErrorOutcome
			);

			// Clear error message after 10 seconds
			setTimeout(() => {
				if (uploadErrorsBySong.get(primaryOutcomeKey)?.id !== uploadErrorOutcome.id) {
					return;
				}
				uploadErrorsBySong = withoutMapKey(uploadErrorsBySong, primaryOutcomeKey);
			}, 10000);
		} finally {
			finishLocalSongAction(localActionKey, localAction);
		}
	};

	const populateNextDisplayId = async (currentPath: string) => {
		const ownerAtStart = currentOwnerId;
		const requestKey = `${ownerAtStart}${String.fromCharCode(0)}${currentPath}`;
		if (shouldSkipAutoPopulate(autoPopulateInFlightPaths, requestKey)) {
			return;
		}

		// Restore cached value on revisit without re-fetching
		const cachedId = getCachedDisplayId(autoPopulatedForPaths, currentPath);
		if (cachedId !== undefined) {
			if (displayId === 0) {
				displayId = cachedId;
				autoPopulatedDisplayId = { path: currentPath, value: cachedId };
			}
			return;
		}

		// Mark path synchronously before async call to prevent duplicate IPC invocations
		autoPopulateInFlightPaths.add(requestKey);

		try {
			const next = await simFileService.getNextDisplayId();
			if (!Number.isSafeInteger(next)) {
				throw new Error('Invalid next displayId response');
			}
			// Owner switched mid-flight: the previous account's next-id must
			// not enter this owner's cache or form.
			if (currentOwnerId !== ownerAtStart) return;
			// Record that we fetched for this path even if user navigated away,
			// to prevent duplicate calls if they navigate back
			autoPopulatedForPaths.set(currentPath, next);
			// Guard against stale responses: skip mutation if user switched songs
			if (song.path !== currentPath) return;
			if (displayId === 0) {
				displayId = next;
				autoPopulatedDisplayId = { path: currentPath, value: next };
			}
			displayIdAutoPopulateError = null;
		} catch (error) {
			console.warn('Failed to fetch next displayId:', error);
			// Guard against stale rejections: skip error mutation if the user
			// switched songs or the account changed mid-flight.
			if (currentOwnerId !== ownerAtStart) return;
			if (song.path !== currentPath) return;
			displayIdAutoPopulateError =
				'Could not fetch the next display ID. You can enter it manually or retry.';
		} finally {
			autoPopulateInFlightPaths.delete(requestKey);
		}
	};

	const handleRetryDisplayIdAutoPopulate = () => {
		if (!song.path || song.linkedSimFile || !$authStore.isAuthenticated) return;
		displayIdAutoPopulateError = null;
		void populateNextDisplayId(song.path);
	};

	// Handle showing autocomplete popup
	const handleShowAutocomplete = (event: MouseEvent) => {
		event.preventDefault();
		event.stopPropagation();

		// Center the popup on screen
		autocompletePosition = {
			top: window.innerHeight / 2 - 200, // Subtract half of estimated popup height
			left: window.innerWidth / 2 - 200, // Subtract half of popup width (400px)
			width: 400
		};

		showAutocomplete = true;
	};

	const handleCloudSongSelect = async (selectedSong: CloudSong) => {
		showAutocomplete = false;
		if (
			!selectedSong ||
			!song.path ||
			song.linkedSimFile ||
			!$authStore.isAuthenticated ||
			isAnyLinking
		)
			return;

		// Details are reused across selections. The request belongs to this
		// folder even if another row is selected before it finishes.
		const targetPath = song.path;
		const workspacePath = $workspaceStore.path;
		const subWorkspace = $workspaceStore.currentSubWorkspace;
		const userId = $authStore.user?.id;
		const key = currentLocalSongActionKey;
		const action = beginLocalSongAction(key, 'link');
		if (!action) return;
		linkingError = null;
		// Scope-generation token captured before the prior read and cloud
		// fetch: an A→B→A switch restores equal store values, so only the
		// generation distinguishes this request's scope.
		const generationToken = linkingService.captureGeneration();
		const isCurrentWorkspace = () =>
			!disposed &&
			$workspaceStore.path === workspacePath &&
			$workspaceStore.currentSubWorkspace === subWorkspace &&
			$authStore.isAuthenticated &&
			$authStore.user?.id === userId &&
			linkingService.isGenerationCurrent(generationToken);
		// Same per-path guard as confirm/unlink/resolve: a competing
		// same-path link operation must not interleave with this link's
		// prior read, conditional native write, and store commit.
		const releaseLinkOperation = tryBeginLinkOperation(targetPath);
		if (!releaseLinkOperation) {
			if (isCurrentWorkspace() && song.path === targetPath) {
				linkingError =
					'Another link operation is in progress for this song. Please try again.';
			}
			finishLocalSongAction(key, action);
			return;
		}

		try {
			// Capture the device association before the catalog await. If a
			// same-path explicit link lands while that request is in flight,
			// the conditional write below compares against this original
			// association and loses instead of overwriting the newer link.
			const expectedDeviceIdPromise = linkingService.deviceLinkPriorAtPath(targetPath);
			const result = await desktopHost.fetchCloudSong(selectedSong.id);
			if (!isCurrentWorkspace()) return;
			if (!result.success || !result.cloudSongData) {
				throw new Error(result.error || 'Failed to link song to cloud');
			}
			// Manual link: durable only once the native write succeeds;
			// on failure surface the error and do not mark it linked.
			const expectedDeviceId = await expectedDeviceIdPromise;
			if (!isCurrentWorkspace()) return;
			const persistResult = await persistSongLink(
				targetPath,
				String(result.cloudSongData.id),
				expectedDeviceId,
				userId ? String(userId) : '',
				workspacePath || ''
			);
			if (persistResult === 'changed') {
				throw new Error(
					'This song’s link changed while preparing. The newer link was preserved; please try again.'
				);
			}
			if (persistResult !== 'set') {
				throw new Error('Song found, but the link on this device could not be saved.');
			}
			// Generation recheck before the commit: persistSongLink's own
			// scope check compares values, which an A→B→A switch satisfies.
			if (!isCurrentWorkspace()) return;
			workspaceStore.linkSimFileToFolder(targetPath, result.cloudSongData);
			workspaceStore.removeDriveCandidate(targetPath);
		} catch (error) {
			if (isCurrentWorkspace() && song.path === targetPath) {
				linkingError =
					error instanceof Error ? error.message : 'Failed to link song to cloud';
			}
		} finally {
			releaseLinkOperation();
			finishLocalSongAction(key, action);
		}
	};

	type LinkedSaveDetail = {
		displayId: number | string;
		publishDate: string;
		videoPreviewUrl: string;
		downloadUrl: string;
	};

	// Save for a linked song changes metadata only. isPublished is never sent
	// (visibility has its own control), and downloadUrl is omitted while a Drive
	// archive is bound, so a stale form cannot undo a publication. Only the given
	// fields are sent; Save gives all of them and the parsed metadata too, while
	// Publish gives its changed fields alone. Resolves with the saved record, or
	// null when nothing was saved.
	const saveLinkedSimfile = async (
		detail: Partial<LinkedSaveDetail>,
		includeMetadata = true
	): Promise<SimfileModel | null> => {
		if (!song.linkedSimFile || !song.linkedSimFileId) {
			console.error('No linked simfile to update');
			return null;
		}
		let saved: SimfileModel | null = null;

		const targetSong = song;
		const targetPath = song.path;
		const simfileId = song.linkedSimFileId;
		const workspacePath = $workspaceStore.path || '';
		// Initiating scope, bound into the device-link persist below: an
		// account/workspace switch while the server update is in flight must not
		// rebind this scope to the new current one. The linking-scope GENERATION is
		// captured too: an A→B→A or subworkspace switch restores equal store
		// values, so only the generation distinguishes this update's scope.
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		const linkingGeneration = linkingService.captureGeneration();
		const isUpdateScopeCurrent = () =>
			liveOwnerId() === ownerAtStart &&
			liveWorkspacePath() === workspaceAtStart &&
			linkingService.isGenerationCurrent(linkingGeneration);
		const localActionKey = getLocalSongActionKey(targetSong, workspacePath, ownerAtStart);
		const primaryOutcomeKey = getPrimaryOutcomeKey(targetSong, workspacePath, ownerAtStart);
		if (currentDriveOperation) return null;
		const localAction = beginLocalSongAction(localActionKey, 'update');
		if (!localAction) return null;
		const selectionToken = selectionGeneration;
		updateErrorsBySong = withoutMapKey(updateErrorsBySong, primaryOutcomeKey);
		primarySaveSuccess = undefined;

		// Shared per-path guard (same one confirm/unlink/resolve and the manual
		// cloud link use). Acquired BEFORE the server update so the captured
		// native prior below cannot be invalidated by a competing same-path link
		// operation. Busy aborts before any server mutation.
		let linkOperationRelease: (() => void) | null = null;
		try {
			const release = tryBeginLinkOperation(targetPath);
			if (!release) {
				throw new Error(
					'Another link operation is in progress for this song. Please try again.'
				);
			}
			linkOperationRelease = release;
			// Snapshot EVERYTHING the server update needs BEFORE the awaited native
			// prior read below: a selection change while that read is in flight
			// reparses another song into parsedLocalData/parsedPath and swaps the
			// `song` prop, so values read after the await could belong to a
			// different record. targetSong/targetPath are the captured node; parsed
			// data counts only while it still describes targetPath, and the title
			// comes from the captured node — never the live `song`.
			// Omit downloadUrl for Drive-bound records: the archive owns the URL.
			// Sending a cached downloadUrl here would reintroduce the cross-device
			// race where a stale URL overwrites a newer binding.
			const isDriveBound = Boolean(targetSong.linkedSimFile?.googleDriveFileId);
			const updateData: UpdateSimfileRecordInput = {};
			if (detail.displayId !== undefined) updateData.displayId = Number(detail.displayId);
			if (detail.publishDate !== undefined)
				updateData.publishDate = String(detail.publishDate);
			if (detail.videoPreviewUrl !== undefined) {
				updateData.videoPreviewUrl = String(detail.videoPreviewUrl);
			}
			if (!isDriveBound && detail.downloadUrl !== undefined) {
				updateData.downloadUrl = String(detail.downloadUrl);
			}

			// Add parsed local data if available (BPM, artist) — frozen at
			// initiation: only a parse that still describes THIS path may ride the
			// update.
			if (includeMetadata && parsedPath === targetPath) {
				if (parsedLocalData.bpm) {
					updateData.bpm = parsedLocalData.bpm;
				}
				if (parsedLocalData.artist) {
					updateData.artist = parsedLocalData.artist;
				}
			}
			if (includeMetadata && (targetSong.songTitle || targetSong.name)) {
				updateData.title = targetSong.songTitle || targetSong.name;
			}

			// The device association this update believes is current, read natively
			// and AWAITED before the server update: a server-restored link may
			// legitimately have no native entry (null), and a real prior naming a
			// DIFFERENT simfile means the device link moved — abort before any server
			// mutation and preserve that link.
			const expectedDevicePrior = await linkingService.deviceLinkPriorAtPath(targetPath);
			if (!isUpdateScopeCurrent()) {
				throw new Error(
					'Account or workspace changed while preparing this update. Nothing was changed.'
				);
			}
			if (expectedDevicePrior !== null && String(expectedDevicePrior) !== String(simfileId)) {
				throw new Error(
					'This song’s link on this device changed to a different record. The update was not saved and the newer link was preserved.'
				);
			}

			const result = await desktopHost.updateSimfileRecord({ simfileId, updateData });
			if (!result.success || !targetSong.linkedSimFile) {
				throw new Error(result.error || 'Failed to update simfile');
			}
			// The scope may have flipped while the server update was in flight:
			// recheck BEFORE the conditional native persist so a stale scope cannot
			// write the device link or commit the workspace model. The server write
			// already landed — report that honestly.
			if (!isUpdateScopeCurrent()) {
				throw new Error(
					'Song updated on the server, but the account or workspace changed before this device’s link could be updated.'
				);
			}

			const updatedSimfile: SimfileModel = {
				...targetSong.linkedSimFile,
				...(result.data || {})
			};
			// Persist before marking linked. The re-assert is conditional on the
			// device entry still being the association captured before the server
			// update (expectedDevicePrior): a conflict resolution or manual link that
			// moved it mid-update is preserved ('changed') and reported honestly.
			const persistResult = await persistSongLink(
				targetPath,
				simfileId,
				expectedDevicePrior,
				ownerAtStart,
				workspaceAtStart
			);
			if (persistResult === 'changed') {
				const preservedSimfileId = currentLinkedSimfileIdForPath(targetPath);
				throw new Error(
					`Song updated on the server, but this device now has a different link${
						preservedSimfileId ? ` (simfile ${preservedSimfileId})` : ''
					}. That link was preserved; the device link was not re-written.`
				);
			}
			if (persistResult !== 'set') {
				throw new Error(
					'Song updated on the server, but the link on this device could not be saved.'
				);
			}
			// Scope/generation recheck AFTER the native persist and BEFORE the
			// workspace commit: an A→B→A switch satisfies the value comparisons
			// inside persistSongLink, so only the generation catches it.
			if (!isUpdateScopeCurrent()) {
				throw new Error(
					'Song updated on the server, but the account or workspace changed before this device’s link could be updated.'
				);
			}
			targetSong.linkedSimFile = updatedSimfile;
			// A new song object lets the form follow the record it now shows.
			if (song.path === targetPath) song = { ...song, linkedSimFile: updatedSimfile };
			workspaceStore.linkSimFileToFolder(targetPath, updatedSimfile);
			if (
				isUpdateScopeCurrent() &&
				isSelectionCurrent({
					generation: selectionGeneration,
					token: selectionToken,
					currentPath: song.path,
					targetPath
				})
			) {
				primarySaveSuccess = { simfileId };
			}
			saved = updatedSimfile;
		} catch (error) {
			console.error('Error updating simfile:', error);
			const updateErrorOutcome = {
				id: ++primaryOutcomeSequence,
				message: error instanceof Error ? error.message : 'Failed to update simfile'
			};
			updateErrorsBySong = new Map(updateErrorsBySong).set(
				primaryOutcomeKey,
				updateErrorOutcome
			);

			// Clear error message after 10 seconds
			setTimeout(() => {
				if (updateErrorsBySong.get(primaryOutcomeKey)?.id !== updateErrorOutcome.id) {
					return;
				}
				updateErrorsBySong = withoutMapKey(updateErrorsBySong, primaryOutcomeKey);
			}, 10000);
		} finally {
			linkOperationRelease?.();
			finishLocalSongAction(localActionKey, localAction);
		}
		return saved;
	};

	const handleUpdateSimfile = async (event: CustomEvent) => {
		await saveLinkedSimfile(event.detail);
	};

	// Publish saves only the fields the owner changed, and nothing when none changed.
	// It resolves with the link Publish approves: the link the owner saw when Publish was
	// clicked, or for a Drive-bound song that record's link, since an edit to the archive's
	// link is never saved. It is decided before the save is awaited: the saved record can
	// show a song another device has meanwhile bound to a different ZIP, and approving that
	// one would let Publish overwrite a ZIP the owner never saw. The server refuses the
	// approved link when the stored one differs, and the owner publishes again from the
	// record shown. Null means the save failed.
	const savePendingEdits = async (): Promise<{ downloadUrl: string } | null> => {
		// The server stores a blank link as none, so a blank one is approved as none too.
		const linkOnScreen = downloadUrl.trim();
		const approved = song.linkedSimFile?.googleDriveFileId
			? (song.linkedSimFile.downloadUrl ?? '')
			: linkOnScreen;
		const changes: Partial<LinkedSaveDetail> = {};
		// The Display ID input yields a string, so it is compared as a number.
		if (Number(displayId) !== suppliedForm.displayId) changes.displayId = displayId;
		if (publishDate !== suppliedForm.publishDate) changes.publishDate = publishDate;
		if (videoPreviewUrl !== suppliedForm.videoPreviewUrl) {
			changes.videoPreviewUrl = videoPreviewUrl;
		}
		if (!song.linkedSimFile?.googleDriveFileId && linkOnScreen !== suppliedForm.downloadUrl) {
			changes.downloadUrl = linkOnScreen;
		}
		// Set before the save is awaited. A write after the await could land on another song
		// the owner has selected meanwhile, or undo a newer link the form has just taken.
		downloadUrl = approved;
		if (Object.keys(changes).length > 0) {
			const saved = await saveLinkedSimfile(changes, false);
			if (!saved) return null;
		}
		return { downloadUrl: approved };
	};

	// Reloads the linked record once a publication finishes, so the new download
	// link and archive id show. The record is cached the way Save caches it, so a
	// later selection cannot bring back the old one.
	const refreshLinkedRecord = async (): Promise<void> => {
		const path = song.path;
		const simfileId = song.linkedSimFileId ? String(song.linkedSimFileId) : null;
		if (!simfileId) return;
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		try {
			const result = await desktopHost.fetchCloudSong(simfileId);
			if (!isScopeLive(ownerAtStart, workspaceAtStart)) return;
			if (!result.success || !result.cloudSongData) return;
			const liveNode = liveLinkedNodeForPath(path);
			if (!liveNode || String(liveNode.linkedSimFileId ?? '') !== simfileId) return;
			const model = result.cloudSongData as SimfileModel;
			workspaceStore.linkSimFileToFolder(path, model);
			// Only the song this record was loaded for takes it on screen; another may be selected now.
			if (song.path === path) song = { ...song, linkedSimFile: model };
		} catch (error) {
			console.warn('Failed to refresh the linked song record:', error);
		}
	};

	// Visibility is a separate control. It changes only isPublished: the Drive
	// link, the archive and the other metadata are left alone.
	const handleVisibilityChange = async (nextIsPublished: boolean): Promise<void> => {
		const targetSong = song;
		const targetPath = song.path;
		const simfileId = song.linkedSimFileId;
		const baseSimfile = targetSong.linkedSimFile;
		if (!baseSimfile || !simfileId || visibilityDisabled) return;
		const workspacePath = $workspaceStore.path || '';
		const ownerAtStart = currentOwnerId;
		const workspaceAtStart = currentWorkspacePath;
		const localActionKey = getLocalSongActionKey(targetSong, workspacePath, ownerAtStart);
		const primaryOutcomeKey = getPrimaryOutcomeKey(targetSong, workspacePath, ownerAtStart);
		if (currentDriveOperation) return;
		const localAction = beginLocalSongAction(localActionKey, 'update');
		if (!localAction) return;
		updateErrorsBySong = withoutMapKey(updateErrorsBySong, primaryOutcomeKey);
		try {
			const result = await desktopHost.updateSimfileRecord({
				simfileId,
				updateData: { isPublished: nextIsPublished }
			});
			if (!result.success || !result.data) {
				throw new Error(result.error || 'Failed to change visibility');
			}
			// Results apply only to the scope that sent them.
			if (!isScopeLive(ownerAtStart, workspaceAtStart)) return;
			const updatedSimfile: SimfileModel = { ...baseSimfile, ...result.data };
			targetSong.linkedSimFile = updatedSimfile;
			// A new song object lets the form follow the record it now shows.
			if (song.path === targetPath) song = { ...song, linkedSimFile: updatedSimfile };
			workspaceStore.linkSimFileToFolder(targetPath, updatedSimfile);
		} catch (error) {
			console.error('Error changing visibility:', error);
			const visibilityErrorOutcome = {
				id: ++primaryOutcomeSequence,
				message: error instanceof Error ? error.message : 'Failed to change visibility'
			};
			updateErrorsBySong = new Map(updateErrorsBySong).set(
				primaryOutcomeKey,
				visibilityErrorOutcome
			);

			// Clear error message after 10 seconds
			setTimeout(() => {
				if (updateErrorsBySong.get(primaryOutcomeKey)?.id !== visibilityErrorOutcome.id) {
					return;
				}
				updateErrorsBySong = withoutMapKey(updateErrorsBySong, primaryOutcomeKey);
			}, 10000);
		} finally {
			finishLocalSongAction(localActionKey, localAction);
		}
	};

	// Handle exporting song to zip
	const handleExportToZip = async () => {
		if (!song.path) {
			console.error('No song path available for export');
			return;
		}

		isExporting = true;
		exportError = null;
		exportSuccess = false;
		exportedFilePath = null;

		try {
			const zipFileName = song.name || 'song';
			const result = await desktopHost.exportSongToZip<ExportSongResult>({
				songPath: song.path,
				songTitle: zipFileName,
				exportDirectory: currentSettings.exportDirectory
			});

			if (result.success) {
				exportSuccess = true;
				exportedFilePath = result.zipPath;
				console.log(
					`Export successful: ${result.filesCount} files exported to ${result.zipPath}`
				);

				// Hide success message after 8 seconds
				setTimeout(() => {
					exportSuccess = false;
					exportedFilePath = null;
				}, 8000);
			} else {
				throw new Error(result.error || 'Failed to export song');
			}
		} catch (error) {
			console.error('Error exporting song:', error);
			exportError = error instanceof Error ? error.message : 'Failed to export song';

			// Clear error message after 10 seconds
			setTimeout(() => {
				exportError = null;
			}, 10000);
		} finally {
			isExporting = false;
		}
	};

	const handleDriveUpload = async (forceCreateReplacement = false): Promise<void> => {
		if (
			currentDriveOperation ||
			!song.path ||
			!song.linkedSimFileId ||
			!$workspaceStore.path ||
			!$googleDriveStore.connection?.connected
		) {
			return;
		}

		const targetSong = song;
		const targetPath = song.path;
		const simfileId = song.linkedSimFileId;
		const workspacePath = $workspaceStore.path || '';
		const ownerAtStart = currentOwnerId;
		const localActionKey = getLocalSongActionKey(targetSong, workspacePath, ownerAtStart);
		const localAction = beginLocalSongAction(localActionKey, 'drive');
		if (!localAction) return;
		const selectionToken = selectionGeneration;
		driveOutcome = undefined;
		try {
			const outcome = await googleDriveService.uploadSongZip({
				simfileId,
				workspacePath,
				songPath: targetPath,
				...(forceCreateReplacement ? { forceCreateReplacement: true } : {}),
				// Re-evaluated inside uploadSongZip after the progress-listener
				// await, immediately before the native invoke: an account or
				// workspace switch during listener setup must not push bytes
				// for a record the user no longer owns here.
				isCurrent: () => isScopeLive(ownerAtStart, workspacePath)
			});
			if (
				isScopeLive(ownerAtStart, workspacePath) &&
				isSelectionCurrent({
					generation: selectionGeneration,
					token: selectionToken,
					currentPath: song.path,
					targetPath
				}) &&
				song.linkedSimFileId === simfileId
			) {
				driveOutcome = {
					simfileId,
					result: outcome
				};
			}
			if (isScopeLive(ownerAtStart, workspacePath)) {
				mergeSuccessfulDriveFields(targetSong, targetPath, simfileId, outcome);
			}
		} finally {
			finishLocalSongAction(localActionKey, localAction);
		}
	};

	const handleRetryDriveUpload = (): void => {
		if (!currentDriveOutcome || currentDriveOutcome.simfileId !== song.linkedSimFileId) return;
		void handleDriveUpload(false);
	};

	const handleCreateReplacementDriveFile = (): void => {
		if (!currentDriveOutcome || currentDriveOutcome.simfileId !== song.linkedSimFileId) return;
		void handleDriveUpload(true);
	};

	const applyParsedResult = (path: string, result: DtxParseResult): void => {
		parsedLocalData = {
			bpm: result.bpm,
			artist: result.artist,
			levels: result.levels || []
		};
		parsedPath = path;
		parseFailure = null;
	};

	const linkedDuringPrepareError =
		'This song was linked while preparing it. Nothing was created; please try again.';
	const scopeChangedDuringPrepareError =
		'Account or workspace changed while preparing this song. Nothing was created; please try again.';

	// A restore/discovery landing while parsing is in flight still attaches the
	// initiating path to an existing catalog record. Re-read the latest store
	// state immediately before any create so we never duplicate that record.
	const liveLinkedNodeForPath = (path: string): TreeNode | null => {
		if (!path) return song.path === path ? song : null;
		const state = get(workspaceStore);
		if (state.selectedSong?.path === path) return state.selectedSong;
		const findInTree = (nodes: TreeNode[]): TreeNode | null => {
			for (const node of nodes) {
				if (node.path === path) return node;
				const nested = findInTree(node.children);
				if (nested) return nested;
			}
			return null;
		};
		return findInTree(state.treeStructure) ?? (song.path === path ? song : null);
	};

	const currentLinkedSimfileIdForPath = (path: string): string | null => {
		const linkedId = liveLinkedNodeForPath(path)?.linkedSimFileId;
		return linkedId ? String(linkedId) : null;
	};

	// DetailPane reuses this component across selections, so parsed state is
	// bound to the path that produced it and obsolete parse completions are
	// ignored. A rejected parse never marks the path ready.
	const ensureParsedForCurrentSong = async (path: string): Promise<void> => {
		if (!path) return;
		if (parsedPath === path) return;
		while (pendingParse?.path === path) {
			const pending = pendingParse;
			await pending.promise;
		}
		if (parsedPath === path) return;
		if (parseFailure?.path === path) throw new Error(parseFailure.message);
		throw new Error('Local DTX files are still being parsed. Try again.');
	};

	// Effect to parse local DTX files when needed
	$effect(() => {
		// Only parse local files if we have a folder path and linked simfile data is missing key information
		const path = song.path;
		const shouldParse =
			path &&
			(!song.linkedSimFile ||
				song.linkedSimFile.bpm === undefined ||
				song.linkedSimFile.bpm === null ||
				song.linkedSimFile.artist === undefined ||
				song.linkedSimFile.artist === null ||
				song.linkedSimFile.artist === '');

		if (!shouldParse) {
			parsedLocalData = {};
			parsedPath = null;
			pendingParse = null;
			parseFailure = null;
			return;
		}

		if (parsedPath !== path) {
			parsedLocalData = {};
			parsedPath = null;
		}
		parseFailure = null;

		const generation = ++parseGeneration;
		let cancelled = false;
		const promise = (async () => {
			try {
				const result = await desktopHost.parseDtxFiles(path);
				if (cancelled || generation !== parseGeneration || song.path !== path) return;
				applyParsedResult(path, result);
			} catch (error) {
				if (cancelled || generation !== parseGeneration || song.path !== path) return;
				console.warn('Failed to parse local DTX files via IPC:', error);
				parsedLocalData = {};
				parsedPath = null;
				const detail =
					error instanceof Error ? error.message : typeof error === 'string' ? error : '';
				parseFailure = {
					path,
					message: detail
						? `Could not parse local DTX files: ${detail} Reselect the song to retry the parse.`
						: 'Could not parse local DTX files. Reselect the song to retry the parse.'
				};
			} finally {
				if (!cancelled && generation === parseGeneration) pendingParse = null;
			}
		})();
		pendingParse = { path, generation, promise };

		return () => {
			cancelled = true;
		};
	});

	// Convert song data to simfile format for ChartDetail component
	// Use parsed local data as fallback when linked simfile data is missing
	const simfileData = $derived(() => {
		const linkedSimfile = song.linkedSimFile;
		const fallbackDtxFiles: SimfileDtxFile[] = parsedLocalData.levels
			? parsedLocalData.levels.map((l, index) => ({
					id: index + 1,
					label: l.label || 'Unknown',
					// Store the raw #DLEVEL value directly — formatLevel decodes it
					// via the DTXManiaCX formula (≥100 → /100, <100 → /10).
					// Mirrors the upload site and DTXFile.level in @dtx/common.
					level: Number(l.level || 0)
				}))
			: [];
		const dtxFiles: SimfileDtxFile[] =
			linkedSimfile?.dtxFiles?.map((file, index) => ({
				...file,
				level: file?.level !== undefined ? Number(file.level) : undefined,
				id: (file as { id?: number })?.id ?? index + 1
			})) || fallbackDtxFiles;

		return {
			title: linkedSimfile?.title || song.songTitle || song.name,
			artist: linkedSimfile?.artist || parsedLocalData.artist,
			bpm: linkedSimfile?.bpm ?? parsedLocalData.bpm,
			// The form is the source of the publishing fields: ChartDetail copies this
			// object back into its bound fields, so it must carry the owner's edits.
			publishDate,
			displayId,
			downloadUrl,
			videoPreviewUrl,
			dtxFiles
		} satisfies Partial<SimfileModel>;
	});

	// The form values the saved record supplied last. A field whose form value still equals
	// its supplied value takes the next record; a field the owner typed into keeps it.
	const emptyForm = { displayId: 0, publishDate: '', downloadUrl: '', videoPreviewUrl: '' };
	let suppliedForm = emptyForm;

	// Reset fallback fields before rendering another folder, changing its
	// link, or switching the authenticated owner: owner-dependent entry
	// state (typed folder input, retain-local choice) must never carry one
	// account's in-progress work over to another.
	$effect.pre(() => {
		if (!songPath) return;
		currentSimfileId;
		const ownerId = currentOwnerId;
		if (ownerId !== autoPopulateOwnerId) {
			// Per-account display-id suggestions: drop the previous owner's
			// cached values on switch (in-flight markers self-clean).
			autoPopulateOwnerId = ownerId;
			autoPopulatedForPaths.clear();
		}
		linkingError = null;
		displayId = 0;
		publishDate = '';
		downloadUrl = '';
		videoPreviewUrl = '';
		suppliedForm = emptyForm;
		autoPopulatedDisplayId = null;
		displayIdAutoPopulateError = null;
		// Manual folder entry and the retain-local choice are per-song:
		// never carry Song A's input/choice over to Song B.
		manualFolderInput = '';
		retainLocalOnUnlink = false;
	});

	// Form values follow the saved record. A field the owner has typed into keeps the typed
	// value when the record is reloaded (a visibility change, a finished publication); any
	// other field takes the record's value.
	$effect.pre(() => {
		// Read so that an owner change refills the form the reset above has just blanked.
		currentOwnerId;
		const linked = song.linkedSimFile;
		const supplied = {
			displayId: linked?.displayId || 0,
			publishDate: linked?.publishDate || dayjs().format('YYYY-MM-DD'),
			downloadUrl: linked?.downloadUrl || '',
			videoPreviewUrl: linked?.videoPreviewUrl || ''
		};
		untrack(() => {
			// The Display ID input yields a string, so it is compared as a number.
			if (Number(displayId) === suppliedForm.displayId) displayId = supplied.displayId;
			if (publishDate === suppliedForm.publishDate) publishDate = supplied.publishDate;
			// A Drive-bound song's link is always the record's: an edit to it is never saved.
			if (linked?.googleDriveFileId || downloadUrl === suppliedForm.downloadUrl) {
				downloadUrl = supplied.downloadUrl;
			}
			if (videoPreviewUrl === suppliedForm.videoPreviewUrl) {
				videoPreviewUrl = supplied.videoPreviewUrl;
			}
			suppliedForm = supplied;
		});
	});

	$effect(() => {
		const currentPath = song.path;
		if (!currentPath || song.linkedSimFile || !$authStore.isAuthenticated) return;
		void populateNextDisplayId(currentPath);
	});

	$effect(() => {
		if (song.path === selectedSongPath) return;
		selectedSongPath = song.path;
		selectionGeneration += 1;
		primarySaveSuccess = undefined;
		driveOutcome = undefined;
	});
</script>

{#if currentPrimarySaveSuccess && $authStore.isAuthenticated}
	<p class="border-green/40 bg-green/10 text-green m-4 rounded-lg border p-3 text-sm">
		{$_('googleDrive.songDetails.saved')}
	</p>
{/if}

{#if currentSimfileId}
	<GoogleDriveUploadStatus
		simfileId={currentSimfileId}
		outcome={currentDriveOutcome}
		onRetry={handleRetryDriveUpload}
		onCreateReplacement={handleCreateReplacementDriveFile}
	/>
{/if}

{#if $authStore.isAuthenticated && (song.path || song.linkedSimFileId)}
	<section
		class="border-hairline bg-surface-1 m-4 space-y-2 rounded-lg border p-3"
		aria-labelledby="drive-backup-title"
	>
		<h3 id="drive-backup-title" class="text-hi text-sm font-medium">
			{$_('googleDrive.backup.title')}
		</h3>
		<p class="text-dim text-xs">{$_('googleDrive.backup.separateFromPublished')}</p>

		{#if backupError}
			<p class="text-red text-sm" role="alert">{backupError}</p>
		{/if}

		{#if isBackupActionInProgress}
			<p class="text-cyan text-sm">{$_('googleDrive.backup.working')}</p>
		{:else if backupCandidate?.conflictSimfileId}
			<p class="text-yellow text-sm">{$_('googleDrive.backup.conflict')}</p>
			<div class="flex flex-wrap gap-2">
				<button
					class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none"
					onclick={() => void handleResolveBackupConflict(true)}
				>
					{$_('googleDrive.backup.useCloudLink')}
				</button>
				<button
					class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
					onclick={() => void handleResolveBackupConflict(false)}
				>
					{$_('googleDrive.backup.keepDeviceLink')}
				</button>
			</div>
		{:else if driveBackup && driveBackupKey === backupFetchCurrentKey && (driveBackup.status === 'LINKED' || driveBackup.status === 'STALE')}
			{#if driveBackup.status === 'LINKED'}
				<p class="text-green text-sm">
					{$_('googleDrive.backup.linked', {
						values: { name: driveBackup.folderName ?? driveBackup.folderId }
					})}
				</p>
			{:else}
				<p class="text-yellow text-sm">
					{$_('googleDrive.backup.stale', {
						values: { name: driveBackup.folderName ?? driveBackup.folderId }
					})}
				</p>
				<p class="text-dim text-xs">{$_('googleDrive.backup.pendingSync')}</p>
				{#if backupCandidate?.status === 'UNIQUE' && backupCandidate.folderId}
					<button
						class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none"
						onclick={() =>
							handleBackupLinkToFolder(backupCandidate.folderId, {
								replaceIntent: true
							})}
					>
						{$_('googleDrive.backup.relink')}
					</button>
					<p class="text-dim font-mono text-xs">{currentRecordCatalogLabel}</p>
				{:else if backupCandidate?.status === 'AMBIGUOUS'}
					<!-- Stale record with ambiguous matches: relink THIS record
						to an explicitly chosen candidate folder. -->
					<p class="text-yellow text-sm">{$_('googleDrive.backup.ambiguous')}</p>
					<p class="text-dim font-mono text-xs">{currentRecordCatalogLabel}</p>
					<div class="space-y-1">
						{#each backupCandidate.candidates as option (option.folderId)}
							<div class="flex flex-wrap items-center gap-2">
								<span class="text-hi text-sm">
									{option.folderName ?? option.folderId}
								</span>
								{#if option.folderName}
									<span class="text-dim font-mono text-xs">
										{option.folderId}
									</span>
								{/if}
								<button
									class="border-hairline rounded-lg border px-2 py-1 text-xs focus:outline-none"
									onclick={() => openDriveFolder(option.folderId)}
								>
									{$_('googleDrive.backup.openFolder')}
								</button>
								<button
									class="bg-magenta rounded-lg px-2 py-1 text-xs font-medium text-[#16001a] hover:opacity-90 focus:outline-none"
									onclick={() =>
										handleBackupLinkToFolder(option.folderId, {
											replaceIntent: true
										})}
								>
									{$_('googleDrive.backup.relink')}
								</button>
							</div>
						{/each}
					</div>
				{/if}
			{/if}
			<button
				class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
				onclick={() => openDriveFolder(driveBackup.folderId)}
			>
				{$_('googleDrive.backup.openFolder')}
			</button>
			<label class="text-dim flex items-center gap-2 text-xs">
				<input type="checkbox" bind:checked={retainLocalOnUnlink} />
				{$_('googleDrive.backup.retainLocal')}
			</label>
			<button
				class="border-red/40 bg-red/10 text-red hover:bg-red/20 rounded-lg px-3 py-1.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
				onclick={handleBackupUnlink}
				disabled={!song.path || driveBackupLookupPending}
			>
				{$_('googleDrive.backup.unlink')}
			</button>
		{:else if driveBackup && driveBackupKey === backupFetchCurrentKey && driveBackup.status !== 'LINKED' && driveBackup.status !== 'STALE'}
			<p class="text-yellow text-sm">{$_('googleDrive.backup.reconnectRequired')}</p>
			<button
				class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
				onclick={handleOpenAccountDriveSettings}
			>
				{$_('googleDrive.backup.openSettings')}
			</button>
			<!-- Server unlink is ownership-only (no live grant/root needed),
				so unlinking stays available while reconnect is required. -->
			<label class="text-dim flex items-center gap-2 text-xs">
				<input type="checkbox" bind:checked={retainLocalOnUnlink} />
				{$_('googleDrive.backup.retainLocal')}
			</label>
			<button
				class="border-red/40 bg-red/10 text-red hover:bg-red/20 rounded-lg px-3 py-1.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
				onclick={handleBackupUnlink}
				disabled={!song.path || driveBackupLookupPending}
			>
				{$_('googleDrive.backup.unlink')}
			</button>
		{:else if backupCandidate?.status === 'UNIQUE' && backupCandidate.folderId}
			<p class="text-dim text-sm">
				{$_('googleDrive.backup.exactMatch', {
					values: { name: backupCandidate.folderName ?? backupCandidate.folderId }
				})}
			</p>
			{#if song.linkedSimFileId || backupCandidate.linkedSimfileId || backupCandidate.candidateSimfileId}
				<p class="text-dim font-mono text-xs">{backupLinkTargetCatalogLabel}</p>
				<button
					class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none"
					onclick={() => handleBackupLinkToFolder(backupCandidate.folderId)}
				>
					{$_('googleDrive.backup.linkFolder')}
				</button>
				{#if song.linkedSimFileId}
					<!-- Manual catalog link with no Drive source yet: unlinking
						must remain available here (with the retain choice), not
						only link-or-nothing. -->
					<label class="text-dim flex items-center gap-2 text-xs">
						<input type="checkbox" bind:checked={retainLocalOnUnlink} />
						{$_('googleDrive.backup.retainLocal')}
					</label>
					<button
						class="border-red/40 bg-red/10 text-red hover:bg-red/20 rounded-lg px-3 py-1.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
						onclick={handleBackupUnlink}
						disabled={!song.path || driveBackupLookupPending}
					>
						{$_('googleDrive.backup.unlink')}
					</button>
				{/if}
			{:else}
				<button
					class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none"
					onclick={() => handleCreateLinkedDraftForFolder(backupCandidate.folderId)}
				>
					{$_('googleDrive.backup.createDraft')}
				</button>
			{/if}
			<p class="text-dim text-xs">{$_('googleDrive.backup.pendingSync')}</p>
		{:else if backupCandidate?.status === 'AMBIGUOUS'}
			<p class="text-yellow text-sm">{$_('googleDrive.backup.ambiguous')}</p>
			<div class="space-y-1">
				{#each backupCandidate.candidates as option (option.folderId)}
					<div class="flex flex-wrap items-center gap-2">
						<span class="text-hi text-sm">{option.folderName ?? option.folderId}</span>
						{#if option.folderName}
							<span class="text-dim font-mono text-xs">{option.folderId}</span>
						{/if}
						<button
							class="border-hairline rounded-lg border px-2 py-1 text-xs focus:outline-none"
							onclick={() => openDriveFolder(option.folderId)}
						>
							{$_('googleDrive.backup.openFolder')}
						</button>
						{#if song.linkedSimFileId}
							<!-- Attach this ambiguous folder to the CURRENT record. -->
							<button
								class="border-hairline rounded-lg border px-2 py-1 text-xs focus:outline-none"
								onclick={() => handleBackupLinkToFolder(option.folderId)}
							>
								{$_('googleDrive.backup.linkFolder')}
							</button>
							<span class="text-dim font-mono text-xs">
								{currentRecordCatalogLabel}
							</span>
						{:else if option.linkedSimfileId}
							<button
								class="border-hairline rounded-lg border px-2 py-1 text-xs focus:outline-none"
								onclick={() => handleLinkAmbiguousCandidate(option)}
							>
								{$_('googleDrive.backup.linkFolder')}
							</button>
							<span class="text-dim font-mono text-xs">
								{catalogRecordLabel(catalogModelsById, option.linkedSimfileId)}
							</span>
						{:else}
							<button
								class="border-hairline rounded-lg border px-2 py-1 text-xs focus:outline-none"
								onclick={() => handleCreateLinkedDraftForFolder(option.folderId)}
							>
								{$_('googleDrive.backup.createDraft')}
							</button>
						{/if}
					</div>
				{/each}
			</div>
			{#if song.linkedSimFileId}
				<!-- Device-linked with ambiguous discovery (incl. empty
					candidates): removal must not require picking a folder. -->
				<label class="text-dim flex items-center gap-2 text-xs">
					<input type="checkbox" bind:checked={retainLocalOnUnlink} />
					{$_('googleDrive.backup.retainLocal')}
				</label>
				<button
					class="border-red/40 bg-red/10 text-red hover:bg-red/20 rounded-lg px-3 py-1.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
					onclick={handleBackupUnlink}
					disabled={!song.path || driveBackupLookupPending}
				>
					{$_('googleDrive.backup.unlink')}
				</button>
			{/if}
		{:else if song.linkedSimFileId && driveBackupKey === backupFetchCurrentKey}
			<p class="text-dim text-sm">{$_('googleDrive.backup.notLinked')}</p>
			<p class="text-dim text-xs">{$_('googleDrive.backup.pendingSync')}</p>
			<label class="text-dim flex items-center gap-2 text-xs">
				<input type="checkbox" bind:checked={retainLocalOnUnlink} />
				{$_('googleDrive.backup.retainLocal')}
			</label>
			<button
				class="border-red/40 bg-red/10 text-red hover:bg-red/20 rounded-lg px-3 py-1.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
				onclick={handleBackupUnlink}
				disabled={!song.path || driveBackupLookupPending}
			>
				{$_('googleDrive.backup.unlink')}
			</button>
		{:else}
			<p class="text-dim text-sm">{$_('googleDrive.backup.notLinked')}</p>
			<p class="text-dim text-xs">{$_('googleDrive.backup.pendingSync')}</p>
		{/if}

		<!-- Manual folder ID/URL: validated before any link/open action. -->
		<div class="flex flex-wrap items-end gap-2">
			<div class="min-w-48 flex-1">
				<label for="manual-drive-folder-input" class="text-dim text-xs">
					{$_('googleDrive.backup.manualFolder')}
				</label>
				<input
					id="manual-drive-folder-input"
					type="text"
					bind:value={manualFolderInput}
					placeholder="https://drive.google.com/drive/folders/…"
					class="border-hairline bg-surface-2 text-hi mt-1 w-full rounded-md border px-2 py-1.5 text-sm focus:outline-none"
				/>
			</div>
			<button
				class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
				onclick={handleManualFolderLink}
				disabled={!manualFolderId}
			>
				{$_(
					isVerifiedStaleBackup
						? 'googleDrive.backup.manualRelink'
						: manualLinkCreatesDraft
							? 'googleDrive.backup.createDraft'
							: 'googleDrive.backup.manualLink'
				)}
			</button>
			<button
				class="border-hairline rounded-lg border px-3 py-1.5 text-sm focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
				onclick={() => manualFolderId && openDriveFolder(manualFolderId)}
				disabled={!manualFolderId}
			>
				{$_('googleDrive.backup.openFolder')}
			</button>
		</div>
	</section>
{/if}

{#if pendingDeviceLink && pendingDeviceLink.path === song.path && pendingDeviceLink.simfileId !== song.linkedSimFileId && $authStore.isAuthenticated}
	<div class="border-amber/40 bg-amber/10 m-4 space-y-2 rounded-lg border p-3">
		<p class="text-amber text-sm">{$_('googleDrive.backup.deviceLinkFailed')}</p>
		{#if pendingDeviceLink.error}
			<p class="text-red text-sm">{pendingDeviceLink.error}</p>
		{/if}
		<button
			class="bg-magenta rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] hover:opacity-90 focus:outline-none disabled:opacity-50"
			onclick={handleRetryPendingDeviceLink}
			disabled={isUploading}
		>
			{isUploading
				? $_('googleDrive.backup.working')
				: $_('googleDrive.backup.retryDeviceLink')}
		</button>
	</div>
{/if}

{#snippet folderInfo()}
	<!-- Folder Name -->
	<div class="col-span-1 flex items-center">
		<span class="text-base-text">Folder:</span>
	</div>
	<div class="col-span-7">
		<span class="font-mono-alt text-[13px]">{song.name}</span>
	</div>

	<!-- Song Path -->
	<div class="col-span-1 flex items-center">
		<span class="text-base-text">Path:</span>
	</div>
	<div class="col-span-7">
		<span class="font-mono-alt text-[13px]">{song.path}</span>
	</div>
{/snippet}

{#snippet localFilesSection()}
	<LocalAssetFilesSection
		{isLoadingFiles}
		{fileLoadError}
		onRetry={loadLocalFiles}
		simfileId={song.linkedSimFileId?.toString() || ''}
		userFiles={localFiles}
		loadAssetFiles={loadAssetFilesForDesktop}
		uploadFile={(fileName, songFolderPath, simfileId, targetFileName) =>
			desktopHost.uploadFile<{ success: boolean; error?: string }>(
				fileName,
				songFolderPath,
				simfileId,
				targetFileName
			)}
		songFolderPath={song.path || ''}
		disableUploads={!$authStore.isAuthenticated}
	/>
{/snippet}
<div class="song-details flex h-full min-w-0 flex-col">
	<header
		class="border-hairline flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3"
	>
		<div class="flex w-full items-center justify-between gap-2">
			<h2 class="font-display text-hi text-lg font-semibold">Song Details</h2>
			<button
				class="text-base-text hover:bg-surface-3 hover:text-hi flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs transition-colors"
				onclick={handleClose}
				title="Close details (Esc)"
				aria-label="Close"
			>
				<X size={16} /> Close
			</button>
		</div>
		<div class="flex w-full flex-wrap gap-2 text-[13px] font-medium">
			<button
				class="bg-magenta flex h-9 flex-1 items-center justify-center gap-2 rounded-lg px-3 whitespace-nowrap text-[#16001a] transition-colors hover:bg-pink-400"
				onclick={handleOpenEditor}
				aria-label="Open Editor"
			>
				<Music size={16} /> Open Editor
			</button>
			<button
				class="bg-surface-2 hover:bg-surface-3 text-hi flex h-9 flex-1 items-center justify-center gap-2 rounded-lg px-3 whitespace-nowrap transition-colors disabled:opacity-60"
				onclick={handleExportToZip}
				disabled={isExporting}
				aria-label="Export to ZIP"
			>
				{#if isExporting}
					<span
						class="border-cyan size-4 animate-spin rounded-full border-2 border-t-transparent"
					></span>
					Exporting…
				{:else}
					<Upload size={16} /> Export to ZIP
				{/if}
			</button>
			{#if song.linkedSimFile}
				<button
					class="bg-surface-2 hover:bg-surface-3 text-cyan flex min-h-9 grow items-center justify-center gap-2 rounded-lg px-3 transition-colors disabled:cursor-not-allowed disabled:opacity-60"
					onclick={() => handleDriveUpload(false)}
					disabled={isDriveActionInProgress ||
						isUpdating ||
						currentDriveOperation !== undefined ||
						!$googleDriveStore.connection?.connected}
					aria-label={$_(
						song.linkedSimFile.googleDriveFileId
							? 'googleDrive.songDetails.reupload'
							: 'googleDrive.songDetails.upload'
					)}
				>
					<Upload size={16} />
					{$_(
						song.linkedSimFile.googleDriveFileId
							? 'googleDrive.songDetails.reupload'
							: 'googleDrive.songDetails.upload'
					)}
				</button>
			{/if}
		</div>
	</header>
	{#key songPath}
		{#if song.linkedSimFile}
			{#if song.linkedSimFile.googleDriveFileId}
				<p class="border-amber/40 bg-amber/10 text-amber m-4 rounded-lg border p-3 text-sm">
					{$_('googleDrive.songDetails.linkedWarning')}
				</p>
			{/if}

			<ChartDetail
				folder_upload={folderInfo}
				local_files={localFilesSection}
				simfile={simfileData()}
				showEditor={false}
				showPublishingControls={$authStore.isAuthenticated &&
					!isUpdating &&
					!isDriveActionInProgress &&
					!currentDriveOperation}
				showPublishedToggle={false}
				saveButtonText={$authStore.isAuthenticated
					? $_('googleDrive.songDetails.save')
					: ''}
				bind:displayId
				bind:publishDate
				bind:downloadUrl
				bind:videoPreviewUrl
				on:onSave={$authStore.isAuthenticated ? handleUpdateSimfile : () => {}}
			>
				{#snippet desktop_info()}
					<!-- Status Section - This will be rendered outside the grid -->
					<div class="border-green/40 bg-green/10 rounded-lg border p-3">
						<div class="flex items-center gap-2">
							<Link size={16} class="text-green" />
							<span class="text-green font-semibold">
								{song.linkedSimFile.title}
							</span>
							<span
								class="bg-green/20 text-green rounded px-2 py-1 text-xs font-medium"
							>
								Linked
							</span>
						</div>
					</div>

					<!-- Visibility is separate from Save: it changes only isPublished -->
					{#if $authStore.isAuthenticated}
						<div class="border-hairline bg-surface-2 space-y-2 rounded-lg border p-3">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<span
									id="song-visibility-label"
									class="text-hi text-sm font-medium"
								>
									{$_('googleDrive.songDetails.visibilityLabel')}
								</span>
								<button
									type="button"
									role="switch"
									aria-labelledby="song-visibility-label"
									aria-describedby="song-visibility-help"
									aria-checked={song.linkedSimFile.isPublished ? 'true' : 'false'}
									disabled={visibilityDisabled}
									onclick={() =>
										void handleVisibilityChange(
											!song.linkedSimFile.isPublished
										)}
									class="focus-visible:ring-cyan relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
									class:bg-green={song.linkedSimFile.isPublished}
									class:bg-surface-3={!song.linkedSimFile.isPublished}
								>
									<span
										class="inline-block h-5 w-5 rounded-full bg-white shadow transition-transform"
										class:translate-x-5={song.linkedSimFile.isPublished}
										class:translate-x-0.5={!song.linkedSimFile.isPublished}
									></span>
								</button>
							</div>
							<p id="song-visibility-help" class="text-dim text-xs">
								{$_('googleDrive.songDetails.visibilityHelp')}
							</p>
						</div>
					{/if}

					<!-- Publication: publish the Drive backup as the cloud archive -->
					{#if $authStore.isAuthenticated && song.linkedSimFileId}
						<SimfilePublicationPanel
							simfileId={String(song.linkedSimFileId)}
							ownerId={currentOwnerId}
							workspacePath={currentWorkspacePath}
							backupFolderId={driveBackup?.folderId ?? null}
							isVisible={song.linkedSimFile.isPublished}
							disabled={isUpdating ||
								isDriveActionInProgress ||
								!!currentDriveOperation}
							saveEdits={savePendingEdits}
							onRecordChanged={refreshLinkedRecord}
						/>
					{/if}

					<!-- Update Status Messages -->
					{#if isUpdating && $authStore.isAuthenticated}
						<div class="border-cyan/40 bg-cyan/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<div
									class="border-cyan h-4 w-4 animate-spin rounded-full border-2 border-t-transparent"
								></div>
								<span class="text-cyan text-sm"> Updating cloud song... </span>
							</div>
						</div>
					{/if}

					{#if updateError && $authStore.isAuthenticated}
						<div class="border-red/40 bg-red/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<span class="text-red text-sm">
									Update failed: {updateError}
								</span>
							</div>
						</div>
					{/if}

					<!-- Export Status Messages -->
					{#if isExporting}
						<div class="border-cyan/40 bg-cyan/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<div
									class="border-cyan h-4 w-4 animate-spin rounded-full border-2 border-t-transparent"
								></div>
								<span class="text-cyan text-sm"> Exporting song to ZIP... </span>
							</div>
						</div>
					{/if}

					{#if exportError}
						<div class="border-red/40 bg-red/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<span class="text-red text-sm">
									Export failed: {exportError}
								</span>
							</div>
						</div>
					{/if}

					{#if exportSuccess}
						<div class="border-green/40 bg-green/10 rounded-lg border p-3">
							<div class="flex flex-col gap-1">
								<span class="text-green text-sm font-medium">
									Song exported to ZIP successfully!
								</span>
								{#if exportedFilePath}
									<span class="text-green font-mono text-xs break-all">
										Saved to: {exportedFilePath}
									</span>
								{/if}
							</div>
						</div>
					{/if}
				{/snippet}
			</ChartDetail>
		{:else if song.linkedSimFileId && $authStore.isAuthenticated}
			<div class="border-hairline bg-surface-2 m-4 space-y-2 rounded-lg border p-3">
				{#if linkedModelErrorKey === backupFetchCurrentKey}
					<p class="text-red text-sm" role="alert">
						{$_('googleDrive.songDetails.linkedSongLoadFailed')}
					</p>
					<button
						class="bg-surface-1 border-hairline text-hi rounded-lg border px-3 py-1.5 text-sm focus:outline-none"
						onclick={handleRetryLinkedModel}
					>
						{$_('googleDrive.songDetails.linkedSongRetry')}
					</button>
				{:else}
					<p class="text-cyan text-sm">
						{$_('googleDrive.songDetails.linkedSongLoading')}
					</p>
				{/if}
			</div>
			{@render localFilesSection()}
		{:else}
			<ChartDetail
				folder_upload={folderInfo}
				local_files={localFilesSection}
				simfile={simfileData()}
				showEditor={false}
				showPublishingControls={$authStore.isAuthenticated}
				showPublishedToggle={false}
				bind:displayId
				bind:publishDate
				bind:downloadUrl
				bind:videoPreviewUrl
			>
				{#snippet desktop_info()}
					<!-- Status Section - This will be rendered outside the grid -->
					{#if song.containsDtxFiles && $authStore.isAuthenticated}
						<div class="border-hairline bg-surface-2 rounded-lg border px-3 py-2">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="text-base-text text-[13px]">Local song</span>
								<button
									class="text-cyan hover:bg-surface-3 flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] font-medium transition-colors"
									data-cloud-song-autocomplete-trigger
									onclick={handleShowAutocomplete}
									disabled={isAnyLinking || isUploading}
								>
									{#if isLinking}
										<div
											class="h-3 w-3 animate-spin rounded-full border border-current border-t-transparent"
										></div>
										Linking...
									{:else}
										<Search size={14} />
										Link to Cloud
									{/if}
								</button>
							</div>
						</div>
					{/if}

					{#if displayIdAutoPopulateError && $authStore.isAuthenticated}
						<div class="border-amber/40 bg-amber/10 rounded-lg border p-3">
							<div class="flex items-center justify-between gap-2">
								<span class="text-amber text-sm">
									{displayIdAutoPopulateError}
								</span>
								<button
									class="bg-surface-2 text-cyan shrink-0 rounded px-3 py-1 text-sm font-medium whitespace-nowrap hover:opacity-90 focus:outline-none"
									onclick={handleRetryDisplayIdAutoPopulate}
								>
									Retry
								</button>
							</div>
						</div>
					{/if}

					<!-- Linking Status Messages -->
					{#if isLinking && $authStore.isAuthenticated}
						<div class="border-cyan/40 bg-cyan/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<div
									class="border-cyan h-4 w-4 animate-spin rounded-full border-2 border-t-transparent"
								></div>
								<span class="text-cyan text-sm"> Linking song to cloud... </span>
							</div>
						</div>
					{/if}

					{#if linkingError && $authStore.isAuthenticated}
						<div class="border-red/40 bg-red/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<span class="text-red text-sm">
									Linking failed: {linkingError}
								</span>
							</div>
						</div>
					{/if}

					<!-- Upload Status Messages -->
					{#if isUploading && $authStore.isAuthenticated}
						<div class="border-cyan/40 bg-cyan/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<div
									class="border-cyan h-4 w-4 animate-spin rounded-full border-2 border-t-transparent"
								></div>
								<span class="text-cyan text-sm"> Saving song... </span>
							</div>
						</div>
					{/if}

					{#if uploadError && $authStore.isAuthenticated}
						<div class="border-red/40 bg-red/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<span class="text-red text-sm">
									Save failed: {uploadError}
								</span>
							</div>
						</div>
					{/if}

					<!-- Export Status Messages -->
					{#if isExporting}
						<div class="border-cyan/40 bg-cyan/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<div
									class="border-cyan h-4 w-4 animate-spin rounded-full border-2 border-t-transparent"
								></div>
								<span class="text-cyan text-sm"> Exporting song to ZIP... </span>
							</div>
						</div>
					{/if}

					{#if exportError}
						<div class="border-red/40 bg-red/10 rounded-lg border p-3">
							<div class="flex items-center gap-2">
								<span class="text-red text-sm">
									Export failed: {exportError}
								</span>
							</div>
						</div>
					{/if}

					{#if exportSuccess}
						<div class="border-green/40 bg-green/10 rounded-lg border p-3">
							<div class="flex flex-col gap-1">
								<span class="text-green text-sm font-medium">
									Song exported to ZIP successfully!
								</span>
								{#if exportedFilePath}
									<span class="text-green font-mono text-xs break-all">
										Saved to: {exportedFilePath}
									</span>
								{/if}
							</div>
						</div>
					{/if}
				{/snippet}

				{#snippet save()}
					{#if song.containsDtxFiles && $authStore.isAuthenticated && !isLinking}
						<div class="flex flex-wrap gap-2 text-[13px]">
							{#if isUploading}
								<div class="flex items-center gap-2">
									<div
										class="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent"
									></div>
									{$_('googleDrive.songDetails.saving')}
								</div>
							{:else}
								<button
									class="bg-green grow rounded-lg px-3 py-2 font-semibold text-[#16001a] hover:opacity-90"
									onclick={handleSaveNewSong}
								>
									{$_('googleDrive.songDetails.save')}
								</button>
							{/if}
						</div>
					{/if}
				{/snippet}
			</ChartDetail>
		{/if}
	{/key}
</div>

<!-- Autocomplete Popup -->
{#if $authStore.isAuthenticated}
	<CloudSongAutocomplete
		isOpen={showAutocomplete}
		position={autocompletePosition}
		excludeLinkedSongIds={getLinkedSongIds()}
		onclose={() => (showAutocomplete = false)}
		onselect={handleCloudSongSelect}
	/>
{/if}
