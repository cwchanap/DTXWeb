<script lang="ts">
	import { skillArt } from './art';
	import Cover from './Cover.svelte';
	import { formatSkill } from './format';
	import type { ScoreLabels } from './labels';

	let {
		total,
		labels,
		covers = [],
		size = 'large',
		onclick
	}: {
		total: number;
		labels: ScoreLabels;
		/** Pictures behind the number. */
		covers?: (string | null)[];
		size?: 'large' | 'small';
		onclick?: () => void;
	} = $props();
</script>

{#snippet content()}
	{#if covers.length > 0}
		<span class="mosaic" aria-hidden="true">
			{#each covers as url, index (index)}
				<span class="tile"><Cover {url} variant="backdrop" /></span>
			{/each}
		</span>
	{/if}
	<span class="veil"></span>
	<img class="medal" src={skillArt} alt="" />
	<span class="text">
		<span class="caption">{labels.skill}</span>
		<span class="value score-glow">{formatSkill(total)}</span>
	</span>
{/snippet}

{#if onclick}
	<button
		class="score-panel skill {size}"
		title={labels.skillHint}
		data-testid="score-skill"
		{onclick}
	>
		{@render content()}
	</button>
{:else}
	<div class="score-panel skill {size}" title={labels.skillHint} data-testid="score-skill">
		{@render content()}
	</div>
{/if}

<style>
	.skill {
		display: flex;
		align-items: center;
		gap: 18px;
		width: 100%;
		padding: 0 20px;
		border-color: #3f8fb5;
		background: #0f1c3a;
	}

	.mosaic {
		--backdrop-filter: saturate(1.2);
		--backdrop-opacity: 1;
		position: absolute;
		inset: -30px;
		display: grid;
		grid-template-columns: repeat(6, 1fr);
		align-content: start;
		gap: 4px;
		opacity: 0.5;
		transform: rotate(-7deg) scale(1.12);
	}

	.tile {
		position: relative;
		aspect-ratio: 1;
	}

	.veil {
		position: absolute;
		inset: 0;
		background: linear-gradient(100deg, #0a2c4ef5, #1a2360e0 55%, #4a1d6fb8);
	}

	.medal {
		position: relative;
		flex: none;
		width: 184px;
		height: 164px;
		margin-right: -6px;
		object-fit: contain;
	}

	.text {
		position: relative;
		display: block;
		min-width: 0;
	}

	.caption {
		display: block;
		color: #8df3ff;
		font: 800 21px var(--score-font-display);
		letter-spacing: 0.04em;
	}

	.value {
		--from: #9af4ff;
		display: block;
		font: 700 65px/1.05 var(--score-font-number);
		letter-spacing: -1.5px;
	}

	.small {
		gap: 12px;
		padding: 0 14px;
	}

	.small .medal {
		width: 112px;
		height: 112px;
	}

	.small .caption {
		font-size: 17px;
	}

	.small .value {
		font-size: 50px;
	}

	@container score-view (max-width: 1240px) {
		.large {
			gap: 14px;
			padding: 0 14px 0 16px;
		}

		.large .medal {
			width: 150px;
			height: 134px;
		}

		.large .value {
			font-size: 55px;
		}

		.small .medal {
			width: 92px;
			height: 92px;
		}

		.small .value {
			font-size: 42px;
		}
	}

	@container score-view (max-width: 1030px) {
		.skill {
			justify-content: center;
			gap: 26px;
		}
	}

	@container score (max-width: 700px) {
		.skill {
			gap: 10px;
			justify-content: flex-start;
			padding: 0 14px;
		}

		.skill .medal {
			width: 104px;
			height: 104px;
		}

		.skill .caption {
			font-size: 16px;
		}

		.skill .value {
			font-size: 47px;
		}
	}
</style>
