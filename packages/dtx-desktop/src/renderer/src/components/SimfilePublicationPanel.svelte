<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { _ } from 'svelte-i18n';
	import { desktopHost } from '$lib/services/desktopHost';
	import {
		POLL_INTERVAL_MS,
		SETUP_PUBLICATION_CODES,
		isActivePublicationStatus,
		isArchiveFailure,
		publicationErrorKey
	} from '$lib/services/simfilePublication';
	import type {
		DrivePublishArchive,
		SimfilePublicationInfo,
		SimfilePublicationResult
	} from '$lib/lib/generated/native-api-contracts';

	interface Props {
		simfileId: string;
		ownerId: string;
		workspacePath: string;
		// The song's Drive backup folder. Linking or unlinking it can change whether the song can publish.
		backupFolderId: string | null;
		// The song's visibility. A finished job reads differently for a hidden song.
		isVisible: boolean;
		disabled?: boolean;
		// Saves the form's changed fields, if any. Resolves with the link on screen, or null when a save failed.
		saveEdits: () => Promise<{ downloadUrl: string | null } | null>;
		// Called when a publication reaches PUBLISHED, and when the server reports that the
		// download link changed, so the parent reloads the record. The result is shown only
		// after the promise it returns settles.
		onRecordChanged: () => void | Promise<void>;
	}

	let {
		simfileId,
		ownerId,
		workspacePath,
		backupFolderId,
		isVisible,
		disabled = false,
		saveEdits,
		onRecordChanged
	}: Props = $props();

	type Phase =
		| 'loading'
		| 'unavailable'
		| 'preparing'
		| 'uploading'
		| 'published'
		| 'publishedHidden'
		| 'failed'
		| 'idle';
	type Refusal = { code: string | null };
	type Problem = { code: string | null; paths: string[]; pathCount: number };

	let publication = $state<SimfilePublicationInfo | null>(null);
	let readFailed = $state(false);
	let publishing = $state(false);
	let refusal = $state<Refusal | null>(null);
	let saveFailed = $state(false);
	let needsArchiveChoice = $state(false);
	// The ZIP choice the owner made in this panel. The server does not remember it, and
	// it is dropped once the link it was made for stops being the one that is shown.
	let archiveChoice = $state<DrivePublishArchive | null>(null);
	// The download link the last publish request was sent with. A ZIP choice is for that link.
	let lastRequestedLink: string | null = null;
	// Bumped after every answer that applies, so the poll re-arms even after a failed read.
	let revision = $state(0);
	// A new owner, workspace or song starts a new generation. Answers from an older
	// generation are dropped, and so is any answer after the panel is destroyed.
	let generation = 0;
	// Reads are numbered as they are sent. An answer applies only if its read is newer than the
	// newest read already answered. A failed read does not count, so an older good answer still
	// applies. A publish answer counts for every read sent before it, since those may show the
	// job before it started.
	let readsSent = 0;
	let newestAnsweredRead = 0;
	// Record reloads in flight. Nothing is shown as published or hidden until they settle,
	// because the song's visibility may come from a record that is about to be replaced.
	let reloads = $state(0);

	const scopeKey = (): string => `${ownerId}\u0000${workspacePath}\u0000${simfileId}`;
	const isCurrent = (gen: number, key: string): boolean =>
		gen === generation && key === scopeKey();

	const isActive = $derived(isActivePublicationStatus(publication?.status ?? null));

	const phase = $derived.by((): Phase => {
		if (publishing) return 'preparing';
		if (reloads > 0) return 'loading';
		if (publication?.status === 'PREPARING') return 'preparing';
		if (publication?.status === 'UPLOADING') return 'uploading';
		if (publication === null) return readFailed ? 'unavailable' : 'loading';
		if (publication.status === 'FAILED') return 'failed';
		if (publication.status === 'PUBLISHED') return isVisible ? 'published' : 'publishedHidden';
		return 'idle';
	});

	// A refusal is newer than the stored job, so it wins while it is shown.
	const problem = $derived.by((): Problem | null => {
		if (refusal) return { code: refusal.code, paths: [], pathCount: 0 };
		if (phase === 'failed' && publication) {
			return {
				code: publication.errorCode,
				paths: publication.errorPaths,
				pathCount: publication.errorPathCount
			};
		}
		return null;
	});

	const showSetupHint = $derived(publication !== null && !publication.canPublish && !isActive);
	const isSetupProblem = $derived(
		problem?.code ? SETUP_PUBLICATION_CODES.has(problem.code) : false
	);
	const canStartPublish = $derived(
		!disabled &&
			!publishing &&
			!isActive &&
			publication !== null &&
			publication.canPublish &&
			(!needsArchiveChoice || archiveChoice !== null)
	);

	const actionLabel = $derived(
		phase === 'failed'
			? $_('googleDrive.publication.retry')
			: publication?.isRepublish
				? $_('googleDrive.publication.republish')
				: $_('googleDrive.publication.publish')
	);

	const statusText = $derived(
		phase === 'loading'
			? $_('googleDrive.publication.loading')
			: phase === 'unavailable'
				? $_('googleDrive.publication.loadFailed')
				: phase === 'preparing'
					? $_('googleDrive.publication.preparing')
					: phase === 'uploading'
						? $_('googleDrive.publication.uploading')
						: phase === 'published'
							? $_('googleDrive.publication.published')
							: phase === 'publishedHidden'
								? $_('googleDrive.publication.publishedHidden')
								: phase === 'failed'
									? $_('googleDrive.publication.failed')
									: ''
	);

	const statusClass = $derived(
		phase === 'failed' || phase === 'unavailable'
			? 'text-red'
			: phase === 'publishedHidden'
				? 'text-amber'
				: phase === 'published'
					? 'text-green'
					: 'text-cyan'
	);

	const reloadRecord = async (): Promise<void> => {
		const gen = generation;
		const key = scopeKey();
		reloads += 1;
		try {
			await onRecordChanged();
		} catch (error) {
			console.warn('Failed to reload the song record:', error);
		} finally {
			if (isCurrent(gen, key)) reloads -= 1;
		}
	};

	// A PUBLISHED answer means a job finished. It is new when the panel did not show PUBLISHED
	// before, or when its publishedAt differs from the one shown, as after a republish from
	// another device. The song record may then be stale, so it is reloaded. Repeated reads of
	// the same finish share a publishedAt and do not reload it again.
	// A publish answer always starts a new job, so its failure is new even when the panel showed
	// the same one. A read is new when its failure differs from the one shown, since another
	// device may have caused it. A read of the failure already shown keeps the choice made since.
	const applyPublication = (info: SimfilePublicationInfo, isPublishAnswer = false): void => {
		readFailed = false;
		refusal = null;
		const becamePublished =
			info.status === 'PUBLISHED' &&
			(publication?.status !== 'PUBLISHED' || info.publishedAt !== publication.publishedAt);
		const isNewFailure =
			info.status === 'FAILED' &&
			(isPublishAnswer ||
				publication?.status !== 'FAILED' ||
				publication?.errorCode !== info.errorCode);
		publication = info;
		if (isNewFailure && isArchiveFailure(info.errorCode)) archiveChoice = null;
		// A published job binds its ZIP, so later publishes are republishes that keep that link.
		if (info.status === 'PUBLISHED') {
			archiveChoice = null;
			needsArchiveChoice = false;
		}
		if (becamePublished) void reloadRecord();
	};

	const readStatus = async (): Promise<void> => {
		const gen = generation;
		const key = scopeKey();
		const readNumber = ++readsSent;
		const answerApplies = (): boolean => isCurrent(gen, key) && readNumber > newestAnsweredRead;
		try {
			const result = await desktopHost.simfilePublication(simfileId, ownerId);
			if (!answerApplies()) return;
			if (result.success && result.data) {
				newestAnsweredRead = readNumber;
				applyPublication(result.data);
			} else {
				readFailed = true;
			}
		} catch (error) {
			if (!answerApplies()) return;
			console.warn('Failed to read the song publication:', error);
			readFailed = true;
		} finally {
			if (isCurrent(gen, key)) revision += 1;
		}
	};

	const applyPublishResult = (result: SimfilePublicationResult): void => {
		if (result.success && result.data) {
			needsArchiveChoice = false;
			applyPublication(result.data, true);
			return;
		}
		if (result.code === 'ARCHIVE_CHOICE_REQUIRED') {
			needsArchiveChoice = true;
			refusal = null;
			return;
		}
		// A refusal hides the ZIP choice, so the choice is dropped with it and not sent later.
		needsArchiveChoice = false;
		archiveChoice = null;
		refusal = { code: result.code };
		if (result.code === 'CONFLICT') void readStatus();
		if (result.code === 'TARGET_CHANGED') void reloadRecord();
	};

	// A new ZIP is offered only when the bound ZIP is gone. Its download link changes.
	const canCreateNewZip = $derived(phase === 'failed' && problem?.code === 'ARCHIVE_GONE');

	const publish = async (archiveOverride: DrivePublishArchive | null = null): Promise<void> => {
		if (!canStartPublish) return;
		const gen = generation;
		const key = scopeKey();
		publishing = true;
		refusal = null;
		saveFailed = false;
		try {
			// Pending edits are saved first. A failed save stops here. The link sent is
			// the one saveEdits approves: what the owner saw when Publish was clicked.
			const saved = await saveEdits();
			if (!isCurrent(gen, key)) return;
			if (!saved) {
				saveFailed = true;
				return;
			}
			const expectedDownloadUrl = saved.downloadUrl || null;
			// A ZIP choice is for the link it was made for. Another link goes without it.
			if (expectedDownloadUrl !== lastRequestedLink) archiveChoice = null;
			lastRequestedLink = expectedDownloadUrl;
			const archive = archiveOverride ?? archiveChoice ?? undefined;
			const result = await desktopHost.publishSimfile({
				simfileId,
				expectedDownloadUrl,
				archive,
				expectedOwnerId: ownerId
			});
			if (!isCurrent(gen, key)) return;
			// Every read sent so far may show the job before it started. Their answers are older.
			newestAnsweredRead = readsSent;
			applyPublishResult(result);
		} catch (error) {
			if (!isCurrent(gen, key)) return;
			console.error('Failed to publish the song:', error);
			refusal = { code: null };
		} finally {
			if (isCurrent(gen, key)) {
				publishing = false;
				revision += 1;
			}
		}
	};

	const openSettings = async (): Promise<void> => {
		try {
			await desktopHost.openAccountDriveSettings(
				problem?.code === 'ARCHIVE_NOT_AUTHORIZED' ? simfileId : undefined
			);
		} catch (error) {
			console.error('Failed to open the account page:', error);
		}
	};

	// The backup folder the last status read was for. A change to it means the folder was
	// linked or unlinked, which can change whether the song can publish, so the status is read
	// again. A song switch records its folder in the scope effect below, so it reads only once.
	let readForBackupFolderId = untrack(() => backupFolderId);

	// A new owner, workspace or song starts from nothing and reads its own status.
	$effect(() => {
		void scopeKey();
		untrack(() => {
			generation += 1;
			publication = null;
			readFailed = false;
			publishing = false;
			refusal = null;
			saveFailed = false;
			needsArchiveChoice = false;
			archiveChoice = null;
			reloads = 0;
			readForBackupFolderId = backupFolderId;
			void readStatus();
		});
	});

	$effect(() => {
		const folderId = backupFolderId;
		untrack(() => {
			if (folderId === readForBackupFolderId) return;
			readForBackupFolderId = folderId;
			void readStatus();
		});
	});

	// The owner may finish setup on the account page and come back to the app. Reading again
	// then enables Publish. While a job runs, the poll already follows it.
	const onWindowFocus = (): void => {
		if (!isActive && !publishing) void readStatus();
	};

	// Polls only while the job is active. Each answer re-arms the timer, and a
	// scope change or destroy clears it, so no read outlives its song.
	$effect(() => {
		void scopeKey();
		void revision;
		if (!isActive) return;
		const timer = setTimeout(() => void readStatus(), POLL_INTERVAL_MS);
		return () => clearTimeout(timer);
	});

	onDestroy(() => {
		generation += 1;
	});
</script>

<svelte:window onfocus={onWindowFocus} />

<section
	class="border-hairline bg-surface-2 space-y-3 rounded-lg border p-3"
	aria-labelledby="song-publication-heading"
>
	<h4 id="song-publication-heading" class="text-hi text-sm font-medium">
		{$_('googleDrive.publication.heading')}
	</h4>
	<p class="text-dim text-xs">{$_('googleDrive.publication.notice')}</p>

	<div role="status" aria-live="polite" class="space-y-2 text-sm">
		{#if statusText}
			<p class={statusClass}>{statusText}</p>
		{/if}
		{#if saveFailed}
			<p class="text-red">{$_('googleDrive.publication.saveFailed')}</p>
		{/if}
		{#if problem}
			<p class="text-red">{$_(publicationErrorKey(problem.code))}</p>
			{#if problem.paths.length > 0}
				<div class="space-y-1">
					<p class="text-dim text-xs">{$_('googleDrive.publication.affectedFiles')}</p>
					<ul class="text-dim font-mono text-xs break-all">
						{#each problem.paths as path, index (index)}
							<li>{path}</li>
						{/each}
					</ul>
					{#if problem.pathCount > problem.paths.length}
						<p class="text-dim text-xs">
							{$_('googleDrive.publication.affectedFilesMore', {
								values: { count: problem.pathCount - problem.paths.length }
							})}
						</p>
					{/if}
				</div>
			{/if}
		{/if}
	</div>

	{#if needsArchiveChoice}
		<fieldset class="space-y-2">
			<legend class="text-hi mb-1 text-sm font-medium">
				{$_('googleDrive.publication.archiveChoiceLegend')}
			</legend>
			<p class="text-dim text-xs">{$_('googleDrive.publication.archiveChoiceHelp')}</p>
			<label class="flex items-start gap-2 text-sm">
				<input
					type="radio"
					class="mt-1"
					name="archive-choice"
					value="REPLACE_LINKED"
					bind:group={archiveChoice}
				/>
				<span>{$_('googleDrive.publication.archiveReplace')}</span>
			</label>
			<label class="flex items-start gap-2 text-sm">
				<input
					type="radio"
					class="mt-1"
					name="archive-choice"
					value="CREATE_NEW"
					bind:group={archiveChoice}
				/>
				<span>{$_('googleDrive.publication.archiveCreate')}</span>
			</label>
		</fieldset>
	{/if}

	{#if showSetupHint}
		<p class="text-amber text-xs">{$_('googleDrive.publication.setupHint')}</p>
	{/if}

	{#if canCreateNewZip}
		<p class="text-dim text-xs">{$_('googleDrive.publication.createNewHelp')}</p>
	{/if}

	<div class="flex flex-wrap items-center gap-2">
		{#if phase === 'unavailable'}
			<button
				type="button"
				class="bg-surface-3 hover:bg-surface-2 text-cyan focus-visible:ring-cyan min-h-9 rounded-lg px-3 transition-colors focus:outline-none focus-visible:ring-2"
				onclick={() => {
					readFailed = false;
					void readStatus();
				}}
			>
				{$_('googleDrive.publication.reload')}
			</button>
		{:else if phase !== 'loading'}
			<button
				type="button"
				class="bg-magenta focus-visible:ring-cyan min-h-9 rounded-lg px-3 py-1.5 text-sm font-medium text-[#16001a] transition-colors hover:opacity-90 focus:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
				disabled={!canStartPublish}
				onclick={() => void publish()}
			>
				{actionLabel}
			</button>
		{/if}
		{#if canCreateNewZip}
			<button
				type="button"
				class="bg-surface-2 hover:bg-surface-3 text-cyan focus-visible:ring-cyan min-h-9 rounded-lg px-3 transition-colors focus:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50"
				disabled={!canStartPublish}
				onclick={() => void publish('CREATE_NEW')}
			>
				{$_('googleDrive.publication.createNew')}
			</button>
		{/if}
		{#if showSetupHint || isSetupProblem}
			<button
				type="button"
				class="bg-surface-2 hover:bg-surface-3 text-cyan focus-visible:ring-cyan min-h-9 rounded-lg px-3 transition-colors focus:outline-none focus-visible:ring-2"
				onclick={() => void openSettings()}
			>
				{$_('googleDrive.publication.openSettings')}
			</button>
		{/if}
	</div>
</section>
