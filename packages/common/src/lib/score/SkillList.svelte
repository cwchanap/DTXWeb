<script lang="ts">
	import Cover from './Cover.svelte';
	import { formatRate, formatSkill } from './format';
	import type { ScoreLabels } from './labels';
	import LevelChip from './LevelChip.svelte';
	import RankBadge from './RankBadge.svelte';
	import SkillPanel from './SkillPanel.svelte';
	import { topSkills, totalSkill } from './stats';
	import type { ScoreSong } from './types';

	const PODIUM_COLORS = ['#ffd23c', '#d5e4f7', '#ff9f5a'];

	let {
		songs,
		labels,
		onOpen
	}: {
		songs: ScoreSong[];
		labels: ScoreLabels;
		onOpen: (song: ScoreSong) => void;
	} = $props();

	const top = $derived(topSkills(songs));
	const podium = $derived(top.slice(0, PODIUM_COLORS.length));
	const rest = $derived(top.slice(PODIUM_COLORS.length));
</script>

<div class="podium">
	<div class="total"><SkillPanel total={totalSkill(top)} {labels} size="small" /></div>
	{#each podium as { song, chart, skill }, index (song.id)}
		<button
			class="score-panel place"
			style:--c={PODIUM_COLORS[index]}
			data-testid="score-skill-song"
			onclick={() => onOpen(song)}
		>
			<Cover url={song.coverUrl} variant="backdrop" />
			<span class="veil"></span>
			<span class="number">{index + 1}</span>
			{#if chart.bestRank}
				<span class="rank"><RankBadge rank={chart.bestRank} /></span>
			{/if}
			<span class="foot">
				<span class="title">{song.title}</span>
				<span class="line"><b>{formatSkill(skill)}</b><LevelChip {chart} /></span>
			</span>
		</button>
	{/each}
</div>

{#if top.length === 0}
	<p class="score-empty">{labels.noPlays}</p>
{/if}

<!-- Two columns, read from top to bottom. -->
<div class="list" style:--rows={Math.ceil(rest.length / 2)}>
	{#each rest as { song, chart, skill }, index (song.id)}
		<button
			class="row"
			title="{song.artist}, {formatRate(chart.bestRate ?? 0)}%"
			data-testid="score-skill-song"
			onclick={() => onOpen(song)}
		>
			<span class="position">{index + PODIUM_COLORS.length + 1}</span>
			<Cover url={song.coverUrl} />
			<span class="title">{song.title}</span>
			<LevelChip {chart} />
			<span class="rank-slot">
				{#if chart.bestRank}<RankBadge rank={chart.bestRank} />{/if}
			</span>
			<b>{formatSkill(skill)}</b>
		</button>
	{/each}
</div>

<style>
	.podium {
		display: grid;
		grid-template-columns: 1.35fr 1fr 1fr 1fr;
		grid-auto-rows: 180px;
		gap: 16px;
		margin-bottom: 16px;
	}

	.total {
		display: grid;
		min-width: 0;
	}

	.place {
		--backdrop-filter: none;
		--backdrop-opacity: 1;
		--rank-width: 60px;
		--rank-height: 67px;
		display: block;
		min-width: 0;
		border-color: var(--c);
	}

	.veil {
		position: absolute;
		inset: 0;
		background: linear-gradient(180deg, #0a112430 0, #0a112466 38%, #0a1124f2 86%);
	}

	.number {
		position: absolute;
		top: 0;
		left: 0;
		padding: 9px 20px 10px 18px;
		background: var(--c);
		color: #1a1400;
		font: 900 italic 27px/1 var(--score-font-display);
		clip-path: polygon(0 0, 100% 0, 82% 100%, 0 100%);
	}

	.rank {
		position: absolute;
		top: 9px;
		right: 10px;
		filter: drop-shadow(0 2px 8px #000a);
	}

	.foot {
		position: absolute;
		right: 14px;
		bottom: 11px;
		left: 16px;
	}

	.title {
		display: block;
		min-width: 0;
		overflow: hidden;
		color: #fff;
		font: 600 16px var(--score-font-body);
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.line {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}

	.line b {
		color: var(--c);
		font: 700 33px/1.1 var(--score-font-number);
	}

	.list {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		grid-template-rows: repeat(var(--rows), auto);
		grid-auto-flow: column;
		gap: 8px 16px;
	}

	.row {
		--rank-width: 42px;
		--rank-height: 47px;
		display: grid;
		grid-template-columns: 40px 56px minmax(0, 1fr) 62px 44px 82px;
		align-items: center;
		gap: 12px;
		height: 56px;
		padding-right: 16px;
		background: var(--score-panel);
	}

	.row:hover {
		background: #1c2d55;
	}

	.position {
		color: #8fb4ff;
		font: 900 italic 19px var(--score-font-display);
		text-align: right;
	}

	.row b {
		color: var(--score-cyan);
		font: 700 22px var(--score-font-number);
		text-align: right;
	}

	@container score-view (max-width: 1030px) {
		.podium {
			grid-template: 130px 180px / repeat(3, minmax(0, 1fr));
		}

		.total {
			grid-column: 1 / -1;
		}

		.row {
			grid-template-columns: 34px 56px minmax(0, 1fr) 58px 72px;
		}

		.rank-slot {
			display: none;
		}
	}

	@container score (max-width: 700px) {
		.podium {
			grid-template: none;
			grid-auto-rows: 150px;
			gap: 10px;
		}

		.list {
			grid-template: none;
			grid-auto-flow: row;
		}

		.row {
			--cover-width: 48px;
			--cover-height: 52px;
			grid-template-columns: 30px 48px minmax(0, 1fr) 54px 72px;
			gap: 8px;
			height: 52px;
			padding-right: 10px;
		}

		.row .title {
			font-size: 14px;
		}

		.row b {
			font-size: 18px;
		}
	}
</style>
