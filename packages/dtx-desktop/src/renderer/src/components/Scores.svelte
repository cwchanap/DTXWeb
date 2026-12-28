<script lang="ts">
	import { onMount } from 'svelte';
	import { _, locale } from 'svelte-i18n';
	import { Cloud, CloudOff, FolderOpen, Link2, RefreshCw, Upload, X } from '@lucide/svelte';
	import { ScorePages, type ScoreSong, type ScoreView } from '@dtx/common/score';
	import type { DtxmaniaSong } from '../lib/generated/native-api-contracts';
	import { nativeErrorText } from '../lib/nativeError';
	import { skipReasonKey } from '../lib/scoreSkipReason';
	import {
		choicesOf,
		linkSongs,
		matchSongCharts,
		mergeCopies,
		setChoice,
		setPick,
		toScoreSongs,
		type ChartPicks,
		type LibrarySong
	} from '../lib/scoreSource';
	import { desktopHost } from '../services/desktopHost';
	import { buildScoreUpload, uploadScores } from '../services/scoreUpload';
	import { authStore } from '../stores/authStore';
	import { simFileStore } from '../stores/simFileStore';
	import { toastStore } from '../stores/toastStore';
	import ScoreLinkDialog from './ScoreLinkDialog.svelte';

	let view = $state<ScoreView>({ page: 'overview' });

	let dbPath = $state<string | null>(null);
	let library = $state.raw<LibrarySong[]>([]);
	let loading = $state(true);
	let error = $state<string | null>(null);

	/** Choices of every account, or null until they are read. */
	let savedChoices = $state.raw<Record<string, string> | null>(null);
	/** Charts picked by hand, by cloud song id. They last until songs.db is read again. */
	let picks = $state.raw<Record<string, ChartPicks>>({});
	let dialogSongId = $state<string | null>(null);

	let uploading = $state(false);
	/** Shown only while the account that uploaded is signed in. */
	let uploadReport = $state.raw<{
		account: string;
		status: string;
		skipped: string[];
	} | null>(null);

	/** The player's own cloud songs, or null while there is nothing to link to. */
	const cloud = $derived(
		$authStore.isAuthenticated && $authStore.user && $simFileStore.lastUpdated && savedChoices
			? {
					songs: $simFileStore.userSimFiles,
					account: $authStore.user.id,
					choices: choicesOf(savedChoices, $authStore.user.id)
				}
			: null
	);
	const links = $derived(cloud && linkSongs(library, cloud.songs, cloud.choices));
	const songs = $derived(toScoreSongs(library, links, desktopHost.assetUrl));
	const linkedCount = $derived(songs.filter(({ linked }) => linked).length);
	/** The listed song that each cloud song is linked to, by cloud song id. */
	const owners = $derived(
		new Map(
			songs.flatMap(({ id, title }) => {
				const linkedTo = links?.get(id);
				return linkedTo ? [[String(linkedTo.id), title] as const] : [];
			})
		)
	);

	// Signing in again must not bring back a dialog that signing out closed.
	$effect(() => {
		if (!cloud) dialogSongId = null;
	});

	const message = $derived.by(() => {
		if (loading) return $_('score.reading');
		if (error) return error;
		if (!dbPath) return $_('score.no_db');
		return songs.length === 0 ? $_('score.empty') : undefined;
	});

	const matchesOf = (song: LibrarySong): (string | null)[] => {
		const linkedTo = links?.get(song.id);
		return linkedTo ? matchSongCharts(song, linkedTo, picks[linkedTo.id]) : [];
	};

	// The last database that was asked for wins, also over the default one.
	let loadGeneration = 0;

	const loadScores = async (path: string): Promise<void> => {
		const generation = ++loadGeneration;
		dbPath = path;
		loading = true;
		error = null;
		picks = {};
		try {
			const parsed = await desktopHost.parseDtxmaniaScores<DtxmaniaSong[]>(path);
			if (generation !== loadGeneration) return;
			library = mergeCopies(parsed);
		} catch (cause) {
			if (generation !== loadGeneration) return;
			library = [];
			error = nativeErrorText(cause) || $_('score.read_failed');
		}
		loading = false;
	};

	onMount(async () => {
		void desktopHost.readScoreSongLinks().then((saved) => (savedChoices = saved));
		const path = await desktopHost.defaultDtxmaniaDbPath();
		if (loadGeneration > 0) return;
		if (path) await loadScores(path);
		else loading = false;
	});

	const handleChooseDb = async (): Promise<void> => {
		const { canceled, filePaths } = await desktopHost.selectDtxmaniaDb();
		if (!canceled && filePaths[0]) await loadScores(filePaths[0]);
	};

	const handleChoose = (songId: string, choice: string | null): void => {
		if (!cloud || !savedChoices) return;
		savedChoices = setChoice(savedChoices, cloud.account, songId, choice);
		desktopHost.writeScoreSongLinks(savedChoices).catch(() => {
			toastStore.error($_('score.save_links_failed'));
		});
	};

	const handlePickChart = (cloudSongId: number, chartId: string, cloudChartId: string): void => {
		picks = { ...picks, [cloudSongId]: setPick(picks[cloudSongId], chartId, cloudChartId) };
	};

	const labelText = (label: string): string => label || $_('score.drums_fallback');

	const skippedText = (chartId: string, reason: string): string => {
		const key = skipReasonKey(reason);
		return $_('score.chart_skipped', { values: { chartId, reason: key ? $_(key) : reason } });
	};

	const handleUpload = async (): Promise<void> => {
		if (!cloud) return;
		const { account } = cloud;
		const { charts, duplicates, unmatched } = buildScoreUpload(
			library
				.filter(({ id }) => links?.has(id))
				.map((song) => ({ ...song, matches: matchesOf(song) }))
		);
		const unmatchedTexts = unmatched.map(({ title, label }) =>
			$_('score.unmatched_chart', { values: { title, label: labelText(label) } })
		);
		if (charts.length === 0) {
			uploadReport = {
				account,
				status: $_('score.nothing_to_upload'),
				skipped: unmatchedTexts
			};
			return;
		}
		uploading = true;
		uploadReport = { account, status: $_('score.uploading'), skipped: [] };
		const { updated, inserted, skipped, failure } = await uploadScores(charts);
		const counts = { values: { updated, inserted } };
		const status =
			failure === null
				? [$_('score.uploaded', counts)]
				: [
						failure || $_('score.upload_failed'),
						...(updated + inserted > 0 ? [$_('score.partial_upload', counts)] : [])
					];
		uploadReport = {
			account,
			status: status.join(' '),
			skipped: [
				...unmatchedTexts,
				...duplicates.map(({ chartId, title, label }) =>
					skippedText(
						chartId,
						$_('score.duplicate_match', { values: { title, label: labelText(label) } })
					)
				),
				...skipped.map(({ chartId, reason }) => skippedText(chartId, reason))
			]
		};
		uploading = false;
	};
</script>

<div class="relative min-w-0 flex-1">
	<ScorePages
		{songs}
		locale={$locale === 'ja' ? 'ja' : 'en'}
		{view}
		{message}
		{actions}
		songActions={cloud ? songActions : undefined}
		onNavigate={(next) => (view = next)}
	/>

	{#if uploadReport && uploadReport.account === cloud?.account}
		<div
			class="border-hairline bg-surface-1 text-base-text absolute right-20 bottom-4 z-10 flex max-w-md items-start gap-3 rounded-lg border p-4 text-sm shadow-xl"
			role="status"
		>
			<div class="min-w-0 flex-1">
				<p class="text-hi">{uploadReport.status}</p>
				{#if uploadReport.skipped.length > 0}
					<ul class="mt-2 max-h-48 overflow-y-auto text-xs text-red-300">
						{#each uploadReport.skipped as text, index (index)}
							<li>{text}</li>
						{/each}
					</ul>
				{/if}
			</div>
			{#if !uploading}
				<button
					class="text-faint hover:text-hi"
					aria-label={$_('score.link.close')}
					onclick={() => (uploadReport = null)}
				>
					<X size={18} />
				</button>
			{/if}
		</div>
	{/if}
</div>

{#if dialogSongId && cloud}
	{@const song = songs.find(({ id }) => id === dialogSongId)}
	{@const librarySong = library.find(({ id }) => id === dialogSongId)}
	{@const linkedTo = links?.get(dialogSongId)}
	{#if song && librarySong}
		<ScoreLinkDialog
			{song}
			cloudSongs={cloud.songs}
			{linkedTo}
			{owners}
			choice={cloud.choices.get(song.id)}
			matches={matchesOf(librarySong)}
			onChoose={(choice) => handleChoose(song.id, choice)}
			onPickChart={(chartId, cloudChartId) =>
				linkedTo && handlePickChart(linkedTo.id, chartId, cloudChartId)}
			onClose={() => (dialogSongId = null)}
		/>
	{/if}
{/if}

{#snippet actions()}
	{#if cloud && songs.length > 0}
		<span class="count" title={$_('score.linked_count')} data-testid="score-link-count">
			<Link2 size={18} aria-hidden="true" />
			{linkedCount} / {songs.length}
		</span>
	{/if}
	<button
		class="score-icon-button"
		aria-label={$_('score.choose_db')}
		title={$_('score.choose_db')}
		disabled={loading || uploading}
		onclick={handleChooseDb}
	>
		<FolderOpen size={18} aria-hidden="true" />
	</button>
	{#if dbPath}
		<button
			class="score-icon-button"
			aria-label={$_('score.reparse')}
			title={$_('score.reparse')}
			disabled={loading || uploading}
			onclick={() => dbPath && loadScores(dbPath)}
		>
			<RefreshCw size={18} aria-hidden="true" />
		</button>
	{/if}
	{#if cloud && songs.length > 0}
		<button class="score-primary-button" disabled={loading || uploading} onclick={handleUpload}>
			<Upload size={18} aria-hidden="true" />{$_('score.upload')}
		</button>
	{/if}
{/snippet}

{#snippet songActions(song: ScoreSong)}
	{@const linkedTo = links?.get(song.id)}
	{@const name = linkedTo
		? $_('score.link.change', { values: { title: linkedTo.title } })
		: $_('score.link.to_cloud')}
	<button
		class="score-icon-button cloud"
		class:unlinked={!linkedTo}
		aria-label={name}
		title={name}
		disabled={uploading}
		onclick={() => (dialogSongId = song.id)}
	>
		{#if linkedTo}
			<Cloud size={22} aria-hidden="true" />
		{:else}
			<CloudOff size={22} aria-hidden="true" />
		{/if}
	</button>
{/snippet}

<style>
	/* Colours of the shared score pages, which these controls sit in. */
	.count {
		display: flex;
		align-items: center;
		gap: 7px;
		margin-right: 6px;
		color: #dbe7fa;
		font: 600 14px var(--score-font-number);
		white-space: nowrap;
	}

	.count :global(svg) {
		color: var(--score-cyan);
	}

	.cloud {
		width: 46px;
		height: 46px;
		background: #0a1124b0;
		color: var(--score-cyan);
	}

	.cloud.unlinked {
		color: var(--score-unlinked);
	}
</style>
