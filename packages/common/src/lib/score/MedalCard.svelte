<script lang="ts">
	import { Music } from '@lucide/svelte';
	import { medalArt } from './art';
	import Cover from './Cover.svelte';
	import { formatLevel } from './format';
	import type { ScoreLabels } from './labels';
	import type { Medal, MedalKind } from './stats';
	import type { ScoreSong } from './types';

	const COLORS: Record<MedalKind, string> = {
		clear: '#2ee6d6',
		fullCombo: '#ffc93a',
		excellent: '#f07bff'
	};

	let {
		kind,
		medal,
		labels,
		onOpen
	}: {
		kind: MedalKind;
		medal: Medal;
		labels: ScoreLabels;
		onOpen: (song: ScoreSong) => void;
	} = $props();

	const song = $derived(medal.song);
</script>

<button
	class="score-panel medal-card"
	class:none={!song}
	style:--c={COLORS[kind]}
	disabled={!song}
	title={song ? `${labels.highestLevel}: ${song.title}` : undefined}
	data-testid="score-medal-{kind}"
	onclick={() => song && onOpen(song)}
>
	{#if song}<Cover url={song.coverUrl} variant="backdrop" />{/if}
	<span class="veil"></span>
	<img class="medal" src={medalArt[kind]} alt="" />
	<span class="caption">{labels[kind]}</span>
	<span class="numbers">
		<span class="level score-glow" title={labels.highestLevel}>{formatLevel(medal.level)}</span>
		<span class="count" title={labels.songCount}>
			<Music size={18} aria-hidden="true" />{medal.count}
		</span>
	</span>
</button>

<style>
	.score-panel.medal-card {
		display: block;
		width: 100%;
		border-color: color-mix(in srgb, var(--c) 55%, #1c2946);
		background: linear-gradient(180deg, color-mix(in srgb, var(--c) 24%, #101a31), #0d1428);
		text-align: center;
	}

	.veil {
		position: absolute;
		inset: 0;
		background: linear-gradient(
			180deg,
			color-mix(in srgb, var(--c) 26%, #0c1428d9),
			#0b1226ee 78%
		);
	}

	.medal {
		position: relative;
		display: block;
		width: 204px;
		max-width: 100%;
		height: 134px;
		margin: 4px auto 0;
		object-fit: contain;
	}

	.caption {
		position: relative;
		display: block;
		margin-top: 2px;
		color: var(--c);
		font: 700 17px var(--score-font-number);
	}

	.numbers {
		position: relative;
		display: flex;
		justify-content: center;
		align-items: center;
		gap: 16px;
		margin-top: 4px;
	}

	.level {
		--from: color-mix(in srgb, var(--c) 45%, #fff);
		--to: var(--c);
		font: 700 52px/1.1 var(--score-font-number);
		letter-spacing: -1px;
	}

	.count {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 4px 12px 4px 9px;
		border: 1px solid color-mix(in srgb, var(--c) 60%, transparent);
		border-radius: 99px;
		background: color-mix(in srgb, var(--c) 24%, #0b1226);
		color: #fff;
		font: 700 21px var(--score-font-number);
	}

	.count :global(svg) {
		color: var(--c);
	}

	.medal-card.none {
		opacity: 1;
	}

	.none .medal {
		filter: grayscale(0.75) brightness(0.62);
	}

	.none .level {
		--from: #5d6f93;
		--to: #46587b;
		filter: none;
	}

	@container score-view (max-width: 1240px) {
		.medal {
			width: 180px;
			height: 118px;
			margin-top: 12px;
		}

		.numbers {
			gap: 10px;
		}

		.level {
			font-size: 42px;
		}

		.count {
			padding: 3px 10px 3px 8px;
			font-size: 17px;
		}
	}

	@container score (max-width: 700px) {
		.medal {
			width: 108px;
			height: 72px;
			margin-top: 8px;
		}

		.caption {
			font-size: 13.5px;
			white-space: nowrap;
		}

		.numbers {
			flex-direction: column;
			gap: 3px;
		}

		.level {
			font-size: 33px;
		}

		.count {
			padding: 2px 9px;
			font-size: 16px;
		}
	}
</style>
