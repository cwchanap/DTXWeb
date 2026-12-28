<script lang="ts">
	import LevelChart from './LevelChart.svelte';
	import MedalCard from './MedalCard.svelte';
	import SkillPanel from './SkillPanel.svelte';
	import type { ScoreLabels } from './labels';
	import { clearedByLevel, medals, topSkills, totalSkill, type MedalKind } from './stats';
	import type { ScoreSong, ScoreView } from './types';

	const MEDALS: MedalKind[] = ['clear', 'fullCombo', 'excellent'];
	const MOSAIC_COVERS = 24;

	let {
		songs,
		labels,
		onNavigate
	}: {
		songs: ScoreSong[];
		labels: ScoreLabels;
		onNavigate: (view: ScoreView) => void;
	} = $props();

	const top = $derived(topSkills(songs));
	const earned = $derived(medals(songs));
</script>

<div class="overview">
	<div class="skill">
		<SkillPanel
			total={totalSkill(top)}
			{labels}
			covers={top.slice(0, MOSAIC_COVERS).map(({ song }) => song.coverUrl)}
			onclick={() => onNavigate({ page: 'skill' })}
		/>
	</div>
	{#each MEDALS as kind (kind)}
		<MedalCard
			{kind}
			medal={earned[kind]}
			{labels}
			onOpen={(song) => onNavigate({ page: 'song', songId: song.id })}
		/>
	{/each}
	<div class="chart"><LevelChart ranges={clearedByLevel(songs)} {labels} /></div>
</div>

<style>
	.overview {
		display: grid;
		grid-template: 264px 1fr / minmax(0, 1.9fr) repeat(3, minmax(0, 1fr));
		gap: 18px;
		min-height: 100%;
	}

	.skill,
	.chart {
		display: grid;
		min-width: 0;
	}

	.chart {
		grid-column: 1 / -1;
	}

	@container score-view (max-width: 1030px) {
		.overview {
			grid-template: 170px 236px 1fr / repeat(3, minmax(0, 1fr));
		}

		.skill {
			grid-column: 1 / -1;
		}
	}

	@container score (max-width: 700px) {
		.overview {
			grid-template: 150px 186px 1fr / repeat(3, minmax(0, 1fr));
			gap: 10px;
		}
	}
</style>
