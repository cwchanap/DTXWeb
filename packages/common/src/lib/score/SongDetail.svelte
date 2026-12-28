<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ArrowLeft, Drum, Flag, Flame, Link, Play, Trophy } from '@lucide/svelte';
	import Cover from './Cover.svelte';
	import { formatCount, formatLevel, formatRate } from './format';
	import type { ScoreLabels } from './labels';
	import RankBadge from './RankBadge.svelte';
	import { chartColumn, defaultChart, isCleared, sortCharts } from './stats';
	import type { ScoreSong } from './types';

	let {
		song,
		labels,
		onBack,
		actions
	}: {
		song: ScoreSong;
		labels: ScoreLabels;
		onBack: () => void;
		/** Controls the app adds at the end of the banner. */
		actions?: Snippet<[ScoreSong]>;
	} = $props();

	let selectedId = $state<string | null>(null);
	const charts = $derived(sortCharts(song.charts));
	const chart = $derived(charts.find(({ id }) => id === selectedId) ?? defaultChart(song));
	const cleared = $derived(isCleared(chart));

	const facts = $derived([
		{ icon: Play, color: '#22d3ee', name: labels.plays, value: chart.plays },
		{ icon: Flag, color: '#2ee58a', name: labels.clears, value: chart.clears },
		{ icon: Trophy, color: '#ffc93a', name: labels.highScore, value: chart.highScore },
		{ icon: Flame, color: '#ff5ca8', name: labels.maxCombo, value: chart.maxCombo }
	]);
</script>

<header>
	<Cover url={song.coverUrl} variant="backdrop" />
	<span class="veil"></span>
	<button class="score-icon-button" aria-label={labels.back} title={labels.back} onclick={onBack}>
		<ArrowLeft size={18} aria-hidden="true" />
	</button>
	<Cover url={song.coverUrl} />
	<div class="name">
		<h2>{song.title}</h2>
		<p>{song.artist}</p>
	</div>
	{#if actions}
		<div class="actions">{@render actions(song)}</div>
	{/if}
</header>

<div class="difficulties" style:--n={charts.length}>
	{#each charts as option (option.id)}
		<button
			class:selected={option.id === chart.id}
			aria-pressed={option.id === chart.id}
			style:--c="var(--score-column-{chartColumn(option)})"
			onclick={() => (selectedId = option.id)}
		>
			<span>
				<span class="caption">{option.label || '–'}</span>
				<b>{formatLevel(option.level)}</b>
			</span>
			{#if isCleared(option) && option.bestRank}
				<RankBadge rank={option.bestRank} />
			{:else}
				<span class="no-record"></span>
			{/if}
		</button>
	{/each}
</div>

<section
	class="score-panel record"
	style:--c="var(--score-column-{chartColumn(chart)})"
	style:--r="var(--score-rank-{chart.bestRank})"
	data-testid="score-record"
>
	{#if chart.plays > 0}
		<div class="top">
			{#if cleared}
				{#if chart.bestRank}<RankBadge rank={chart.bestRank} />{/if}
				<div>
					<div class="rate score-glow">
						{formatRate(chart.bestRate ?? 0)}<small>%</small>
					</div>
					{#if chart.fullCombo}
						<span class="full-combo">
							<Link size={18} aria-hidden="true" />{labels.fullCombo}
						</span>
					{/if}
				</div>
			{:else}
				<div class="rate failed">{labels.failed}</div>
			{/if}
			<dl>
				{#each facts as { icon: Icon, color, name, value } (name)}
					<div style:--k={color}>
						<span class="icon" aria-hidden="true"><Icon size={35} /></span>
						<dt>{name}</dt>
						<dd>{formatCount(value)}</dd>
					</div>
				{/each}
			</dl>
		</div>
		{#if chart.clearMeter}
			<div class="meter">
				<span>{labels.clearMeter}</span>
				<div role="img" aria-label={labels.clearMeter}>
					{#each chart.clearMeter as section, index (index)}
						<i class="section-{section}"></i>
					{/each}
				</div>
			</div>
		{/if}
	{:else}
		<div class="score-empty unplayed">
			<Drum size={64} aria-hidden="true" />{labels.notPlayed}
		</div>
	{/if}
</section>

<style>
	header {
		--backdrop-filter: blur(22px) saturate(1.5);
		--backdrop-opacity: 0.75;
		--backdrop-transform: scale(1.2);
		--cover-width: 132px;
		position: relative;
		display: flex;
		align-items: center;
		gap: 26px;
		/* Fills the padding of the scrolling area. */
		margin: calc(-1 * var(--score-view-pad-y)) calc(-1 * var(--score-view-pad-x)) 20px;
		padding: var(--score-view-pad-y) var(--score-view-pad-x);
		/* Not hidden, which would still let the enlarged backdrop scroll. */
		overflow: clip;
		border-bottom: 1px solid var(--score-line);
	}

	header > :global(.picture) {
		position: relative;
		box-shadow:
			0 0 0 2px #ffffff30,
			0 8px 34px #0009;
	}

	header .score-icon-button {
		position: relative;
		flex: none;
		background: #0a1124b0;
	}

	.veil {
		position: absolute;
		inset: 0;
		background: linear-gradient(90deg, #0a1124c9, #0a112480);
	}

	.name {
		position: relative;
		min-width: 0;
	}

	h2 {
		margin: 0;
		color: #fff;
		font: 800 36px/1.2 var(--score-font-display);
		text-shadow: 0 2px 14px #000a;
		overflow-wrap: anywhere;
	}

	p {
		margin: 6px 0 0;
		color: #dbe7fa;
		font-size: 18px;
		text-shadow: 0 1px 8px #000;
		overflow-wrap: anywhere;
	}

	.actions {
		position: relative;
		flex: none;
		margin-left: auto;
	}

	.difficulties {
		--rank-width: 58px;
		--rank-height: 65px;
		display: grid;
		grid-template-columns: repeat(var(--n), minmax(0, 1fr));
		gap: 12px;
	}

	.difficulties button {
		display: flex;
		align-items: center;
		justify-content: space-between;
		min-width: 0;
		padding: 12px 14px 12px 18px;
		border: 2px solid color-mix(in srgb, var(--c) 32%, #17233f);
		background: linear-gradient(120deg, color-mix(in srgb, var(--c) 26%, #101a31), #0e162c 75%);
	}

	.difficulties .selected {
		border-color: var(--c);
		background: linear-gradient(
			120deg,
			color-mix(in srgb, var(--c) 48%, #101a31),
			color-mix(in srgb, var(--c) 14%, #0e162c)
		);
		box-shadow: 0 0 26px -4px var(--c);
	}

	.caption {
		display: block;
		color: var(--c);
		font: 700 14px var(--score-font-number);
	}

	.difficulties b {
		color: #fff;
		font: 700 38px/1.05 var(--score-font-number);
	}

	.no-record {
		flex: none;
		width: 16px;
		height: 16px;
		margin: 0 18px;
		border: 2px solid #3b4d74;
		border-radius: 50%;
	}

	.score-panel.record {
		margin-top: 18px;
		padding: 34px 48px 38px 40px;
		border-color: color-mix(in srgb, var(--c) 55%, #1c2946);
		background: linear-gradient(120deg, color-mix(in srgb, var(--c) 18%, #111b34), #0d1428 60%);
	}

	.top {
		--rank-width: 196px;
		--rank-height: 212px;
		display: flex;
		align-items: center;
		gap: 22px;
	}

	.rate {
		--from: color-mix(in srgb, var(--r) 40%, #fff);
		--to: var(--r);
		font: 700 94px/1 var(--score-font-number);
		letter-spacing: -2px;
		white-space: nowrap;
	}

	.rate small {
		font-size: 50px;
		letter-spacing: 0;
	}

	.failed {
		color: var(--score-muted);
	}

	.full-combo {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		margin-top: 10px;
		padding: 4px 13px 4px 9px;
		border-radius: 99px;
		background: linear-gradient(#fff3b0, #ffc928);
		color: #2b2000;
		font: 700 17px var(--score-font-number);
	}

	dl {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 26px 52px;
		margin: 0 0 0 auto;
	}

	dl > div {
		display: grid;
		grid-template: 'icon value' auto 'icon name' auto / 66px auto;
		align-items: center;
		column-gap: 18px;
	}

	.icon {
		grid-area: icon;
		display: grid;
		place-items: center;
		width: 66px;
		height: 66px;
		border-radius: 14px;
		background: linear-gradient(145deg, var(--k), color-mix(in srgb, var(--k) 45%, #0b1226));
		color: #fff;
		box-shadow:
			0 0 18px -5px var(--k),
			inset 0 1px #ffffff70;
	}

	dt {
		grid-area: name;
		color: color-mix(in srgb, var(--k) 62%, #fff);
		font-size: 15px;
	}

	dd {
		grid-area: value;
		margin: 0;
		color: #fff;
		font: 700 42px/1.05 var(--score-font-number);
	}

	.meter {
		display: flex;
		align-items: center;
		gap: 16px;
		margin-top: 34px;
		font: 700 16px var(--score-font-number);
	}

	.meter div {
		flex: 1;
		display: flex;
		height: 38px;
		padding: 4px;
		background: #070b17;
	}

	.meter i {
		flex: 1;
	}

	.section-0 {
		background: #222d45;
	}

	.section-1 {
		background: linear-gradient(#5fd0ff, #0b8fe0);
	}

	.section-2 {
		background: linear-gradient(#fff08a, #ffc61c);
	}

	.section-3 {
		background: #65748f;
	}

	.unplayed :global(svg) {
		color: color-mix(in srgb, var(--c) 60%, #33486f);
	}

	@container score-view (max-width: 1240px) {
		.score-panel.record {
			padding: 34px 40px 36px 36px;
		}

		.top {
			--rank-width: 172px;
			--rank-height: 186px;
		}

		.rate {
			font-size: 80px;
		}

		.rate small {
			font-size: 42px;
		}

		dl {
			gap: 26px 36px;
		}
	}

	@container score-view (max-width: 1030px) {
		.top {
			flex-wrap: wrap;
		}

		dl {
			width: 100%;
			margin: 0;
		}

		.difficulties {
			--rank-width: 40px;
			--rank-height: 45px;
		}

		.difficulties b {
			font-size: 28px;
		}

		.no-record {
			margin: 0 8px;
		}
	}

	@container score (max-width: 700px) {
		header {
			--cover-width: 84px;
			gap: 12px;
			margin-bottom: 14px;
		}

		.name {
			flex: 1;
		}

		h2 {
			font-size: 21px;
		}

		p {
			font-size: 14px;
		}

		.difficulties {
			gap: 6px;
		}

		.difficulties button {
			justify-content: center;
			padding: 7px 4px;
			text-align: center;
		}

		.difficulties .caption {
			font-size: 11px;
			letter-spacing: -0.2px;
		}

		.difficulties b {
			font-size: 24px;
		}

		.difficulties :global(.rank),
		.no-record {
			display: none;
		}

		.score-panel.record {
			padding: 18px;
		}

		.top {
			--rank-width: 92px;
			--rank-height: 99px;
			gap: 14px;
		}

		.rate {
			font-size: 48px;
		}

		.rate small {
			font-size: 26px;
		}

		dl {
			gap: 14px;
		}

		dl > div {
			grid-template-columns: 40px auto;
			column-gap: 10px;
		}

		.icon {
			width: 40px;
			height: 40px;
		}

		.icon :global(svg) {
			width: 22px;
			height: 22px;
		}

		dd {
			font-size: 24px;
		}

		.meter span {
			display: none;
		}
	}
</style>
