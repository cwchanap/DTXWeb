<script lang="ts">
	import './theme.css';
	import { tick, untrack, type Snippet } from 'svelte';
	import { LayoutDashboard, Music, Zap } from '@lucide/svelte';
	import background from './art/background.webp';
	import { scoreLabels } from './labels';
	import Overview from './Overview.svelte';
	import SkillList from './SkillList.svelte';
	import SongDetail from './SongDetail.svelte';
	import { TITLE_COLUMN, type SongTableState } from './songTable';
	import SongTable from './SongTable.svelte';
	import type { ScoreLocale, ScoreSong, ScoreView } from './types';

	let {
		songs,
		locale,
		view,
		message,
		onNavigate,
		actions,
		songActions
	}: {
		songs: ScoreSong[];
		locale: ScoreLocale;
		view: ScoreView;
		/** Shown in place of the page, such as while the scores are loading. */
		message?: string;
		onNavigate: (view: ScoreView) => void;
		/** Controls the app adds to the header. */
		actions?: Snippet;
		/** Controls the app adds to the banner of a song. */
		songActions?: Snippet<[ScoreSong]>;
	} = $props();

	const labels = $derived(scoreLabels[locale]);
	const song = $derived(
		view.page === 'song' ? songs.find(({ id }) => id === view.songId) : undefined
	);
	// A song that is no longer there falls back to the list.
	const page = $derived(view.page === 'song' && !song ? 'songs' : view.page);

	const tabs = $derived([
		{ page: 'overview', name: labels.overview, icon: LayoutDashboard },
		{ page: 'songs', name: labels.songs, icon: Music },
		{ page: 'skill', name: labels.skillPage, icon: Zap }
	] as const);

	let table = $state<SongTableState>({ query: '', column: TITLE_COLUMN, reversed: false });
	let scroller: HTMLElement | undefined = $state();
	let listScrollTop = 0;

	const handleScroll = (): void => {
		if (page === 'songs' && scroller) listScrollTop = scroller.scrollTop;
	};

	const openSong = ({ id }: ScoreSong): void => onNavigate({ page: 'song', songId: id });

	// Every page starts at the top, except the list, which returns to where it was.
	$effect(() => {
		const top = page === 'songs' ? untrack(() => listScrollTop) : 0;
		void tick().then(() => scroller && (scroller.scrollTop = top));
	});
</script>

<div class="score-pages" lang={locale} style:--background="url({background})">
	<div class="bar">
		<span class="stripes"></span>
		<h1>SCORES</h1>
		<nav aria-label={labels.pages}>
			{#each tabs as tab (tab.page)}
				{@const active = tab.page === (page === 'song' ? 'songs' : page)}
				<button
					class:active
					aria-current={active ? 'page' : undefined}
					onclick={() => onNavigate({ page: tab.page })}
				>
					<span><tab.icon size={18} aria-hidden="true" />{tab.name}</span>
				</button>
			{/each}
		</nav>
		{#if actions}
			<div class="actions">{@render actions()}</div>
		{/if}
	</div>
	<div class="view" bind:this={scroller} onscroll={handleScroll}>
		{#if message}
			<p class="score-empty" role="status">{message}</p>
		{:else if page === 'overview'}
			<Overview {songs} {labels} {onNavigate} />
		{:else if page === 'songs'}
			<SongTable {songs} {labels} bind:table onOpen={openSong} />
		{:else if page === 'skill'}
			<SkillList {songs} {labels} onOpen={openSong} />
		{:else if song}
			{#key song.id}
				<SongDetail
					{song}
					{labels}
					onBack={() => onNavigate({ page: 'songs' })}
					actions={songActions}
				/>
			{/key}
		{/if}
	</div>
</div>

<style>
	.score-pages::before,
	.score-pages::after {
		content: '';
		position: absolute;
		inset: 0;
		pointer-events: none;
	}

	.score-pages::before {
		background: var(--background) 50% 100% / cover;
		opacity: 0.34;
	}

	.score-pages::after {
		background: linear-gradient(180deg, #090d1ce6, #090d1cb0 60%, #090d1cd9);
	}

	.bar,
	.view {
		position: relative;
		z-index: 1;
	}

	.bar {
		flex: none;
		display: flex;
		align-items: stretch;
		height: 68px;
		padding-right: 24px;
		overflow: hidden;
		border-bottom: 2px solid;
		border-image: linear-gradient(
				90deg,
				#22d3ee,
				#7df3ff 25%,
				#2f6fe8 42%,
				#6d3fd1 70%,
				#e879f9
			)
			1;
		background: linear-gradient(98deg, #0d2a52f5, #0f1330eb 45%, #1b1346f5);
	}

	.stripes {
		flex: none;
		width: 62px;
		background: repeating-linear-gradient(
			115deg,
			#62f0ff 0 8px,
			#22b8ee 8px 13px,
			transparent 13px 19px
		);
		clip-path: polygon(0 0, 100% 0, 48% 100%, 0 100%);
	}

	h1 {
		align-self: center;
		margin: 0 26px 0 8px;
		background: linear-gradient(#fff 20%, #a5f3fc 55%, #22d3ee 62%, #d6fbff);
		background-clip: text;
		color: transparent;
		font: 900 italic 27px/1 var(--score-font-display);
		letter-spacing: -0.3px;
		filter: drop-shadow(0 0 9px #0ea5e966);
		transform: skew(-7deg);
	}

	nav {
		display: flex;
	}

	nav button {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 138px;
		border-right: 1px solid #6d86c42e;
		background: #0b173030;
		color: #b6c7e8;
		font: 700 14.5px var(--score-font-number);
		transform: skew(-14deg);
	}

	nav button:first-child {
		border-left: 1px solid #6d86c42e;
	}

	nav button:focus-visible {
		outline-offset: -4px;
	}

	nav button > span {
		display: flex;
		align-items: center;
		gap: 9px;
		white-space: nowrap;
		transform: skew(14deg);
	}

	nav .active {
		background: linear-gradient(0deg, #22d3ee55, #1676ff20 70%, transparent);
		box-shadow: inset 0 -4px var(--score-cyan);
		color: #fff;
	}

	nav .active :global(svg) {
		color: var(--score-cyan);
	}

	.actions {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-left: auto;
	}

	.view {
		/* The pages use these to reach the edges of the scrolling area. */
		--score-view-pad-y: 22px;
		--score-view-pad-x: 26px;
		container: score-view / inline-size;
		flex: 1;
		min-height: 0;
		padding: var(--score-view-pad-y) var(--score-view-pad-x) var(--score-view-pad-x);
		overflow: hidden auto;
	}

	.view::-webkit-scrollbar {
		width: 10px;
	}

	.view::-webkit-scrollbar-thumb {
		border: 2px solid #0d1428;
		background: #33486f;
	}

	@container score (max-width: 960px) {
		.stripes,
		h1 {
			display: none;
		}

		nav button {
			width: 122px;
			transform: none;
		}

		nav button > span {
			transform: none;
		}
	}

	@container score (max-width: 700px) {
		.bar {
			flex-wrap: wrap;
			height: auto;
			padding: 0;
		}

		nav {
			width: 100%;
			height: 54px;
		}

		nav button {
			flex: 1;
			width: auto;
			min-width: 0;
			font-size: 13.5px;
		}

		.actions {
			padding: 8px 14px;
		}

		.view {
			--score-view-pad-y: 14px;
			--score-view-pad-x: 14px;
		}
	}
</style>
