<script lang="ts">
	import { ChartColumn } from '@lucide/svelte';
	import type { ScoreLabels } from './labels';
	import type { LevelRange } from './stats';

	let { ranges, labels }: { ranges: LevelRange[]; labels: ScoreLabels } = $props();

	// Cyan for easy levels to magenta for hard ones.
	const RAMP = ['#22d3ee', '#3b9dff', '#7a6bff', '#b45cff', '#f05cf0'];

	const highest = $derived(Math.max(1, ...ranges.map(({ count }) => count)));

	const barColor = (index: number): string => {
		const position = (index / Math.max(1, ranges.length - 1)) * (RAMP.length - 1);
		const step = Math.min(Math.floor(position), RAMP.length - 2);
		return `color-mix(in srgb, ${RAMP[step + 1]} ${(position - step) * 100}%, ${RAMP[step]})`;
	};

	const rangeText = (from: number): string => `${from.toFixed(2)}–${(from + 0.49).toFixed(2)}`;
</script>

<section class="score-panel chart">
	<h2><ChartColumn size={24} aria-hidden="true" />{labels.clearedSongs}</h2>
	<ol>
		{#each ranges as { from, count }, index (from)}
			<li
				style:--bar={barColor(index)}
				style:--part={count / highest}
				data-testid="score-level-range"
			>
				<span class="track">
					<span class="range">{rangeText(from)}</span>
					{#if count > 0}
						<span class="bar"></span>
						<span class="count">{count}</span>
					{/if}
				</span>
				<span class="level" aria-hidden="true">
					{index % 2 === 0 ? from.toFixed(2) : ''}
				</span>
			</li>
		{/each}
	</ol>
</section>

<style>
	.chart {
		display: flex;
		flex-direction: column;
		min-height: 380px;
		padding: 18px 26px 10px;
	}

	h2 {
		display: flex;
		align-items: center;
		gap: 10px;
		margin: 0;
		color: #fff;
		font: 700 20px var(--score-font-number);
	}

	h2 :global(svg) {
		color: var(--score-magenta);
	}

	ol {
		flex: 1;
		display: flex;
		min-height: 300px;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	li {
		flex: 1;
		display: flex;
		flex-direction: column;
		min-width: 0;
	}

	.track {
		flex: 1;
		position: relative;
		margin-top: 32px;
		border-bottom: 2px solid #4a5f8c;
	}

	.bar {
		position: absolute;
		bottom: 0;
		left: 50%;
		width: min(46px, 68%);
		height: max(5px, var(--part) * 100%);
		border-radius: 5px 5px 0 0;
		background: linear-gradient(var(--bar), color-mix(in srgb, var(--bar) 28%, transparent));
		box-shadow: 0 0 10px color-mix(in srgb, var(--bar) 35%, transparent);
		transform: translateX(-50%);
	}

	li:hover .bar {
		filter: brightness(1.3);
	}

	.count {
		position: absolute;
		bottom: calc(max(5px, var(--part) * 100%) + 4px);
		left: 50%;
		color: #fff;
		font: 700 20px/1.2 var(--score-font-number);
		transform: translateX(-50%);
	}

	.level {
		height: 34px;
		padding-top: 8px;
		color: #a9bbda;
		font: 600 17px/1.2 var(--score-font-number);
		text-align: center;
		white-space: nowrap;
	}

	.range {
		position: absolute;
		z-index: 1;
		bottom: min(var(--part) * 100% + 34px, 100% - 8px);
		left: 50%;
		padding: 5px 12px;
		border: 1px solid var(--score-cyan);
		background: #0a1124;
		color: var(--score-bright);
		font: 700 17px var(--score-font-number);
		white-space: nowrap;
		opacity: 0;
		pointer-events: none;
		transform: translateX(-50%);
	}

	/* The first and last labels would be cut off by the panel. */
	li:first-child .range {
		left: 0;
		transform: none;
	}

	li:last-child .range {
		left: auto;
		right: 0;
		transform: none;
	}

	li:hover .range {
		opacity: 1;
	}

	@container score (max-width: 700px) {
		.chart {
			min-height: 330px;
			padding: 14px 12px 6px;
		}

		ol {
			min-height: 250px;
		}

		.count {
			font-size: 12.5px;
		}

		.level {
			font-size: 11px;
		}
	}
</style>
