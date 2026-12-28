<script lang="ts">
	import { CloudOff, Music, Search } from '@lucide/svelte';
	import { markArt } from './art';
	import Cover from './Cover.svelte';
	import { formatLevel, formatRate } from './format';
	import type { ScoreLabels } from './labels';
	import RankBadge from './RankBadge.svelte';
	import { chartInColumn, isCleared, isExcellent, OTHER_COLUMN } from './stats';
	import { sortSongs, TITLE_COLUMN, type SongTableState } from './songTable';
	import type { ScoreSong } from './types';

	let {
		songs,
		labels,
		table = $bindable(),
		onOpen
	}: {
		songs: ScoreSong[];
		labels: ScoreLabels;
		/** Kept by the parent, so it survives opening a song and coming back. */
		table: SongTableState;
		onOpen: (song: ScoreSong) => void;
	} = $props();

	const columns = $derived([
		{ id: TITLE_COLUMN, name: labels.song, color: '#dbe7fa' },
		...['BASIC', 'ADVANCED', 'EXTREME', 'MASTER', labels.otherColumn].map((name, index) => ({
			id: index + 1,
			name,
			color: `var(--score-column-${index + 1})`
		}))
	]);
	const visible = $derived(sortSongs(songs, table));

	const handleSort = (id: number): void => {
		table.reversed = table.column === id && !table.reversed;
		table.column = id;
	};

	const ariaSort = (id: number): 'ascending' | 'descending' | undefined => {
		if (table.column !== id) return undefined;
		// Titles start from A, rates start from the highest.
		return (id === TITLE_COLUMN) === table.reversed ? 'descending' : 'ascending';
	};
</script>

<div class="tools">
	<label class="search">
		<Search size={18} aria-hidden="true" />
		<input
			type="search"
			aria-label={labels.search}
			placeholder={labels.search}
			bind:value={table.query}
		/>
	</label>
	<span class="count" data-testid="score-song-count">
		<Music size={18} aria-hidden="true" />{visible.length}
	</span>
</div>

<table>
	<thead>
		<tr>
			{#each columns as { id, name, color } (id)}
				<th style:--c={color} aria-sort={ariaSort(id)}>
					<button
						class:active={table.column === id}
						aria-label={name}
						onclick={() => handleSort(id)}
					>
						<span class="name" class:difficulty={id !== TITLE_COLUMN}>{name}</span>
						{#if table.column === id}
							<span aria-hidden="true">
								{ariaSort(id) === 'ascending' ? '▲' : '▼'}
							</span>
						{/if}
					</button>
				</th>
			{/each}
		</tr>
	</thead>
	<tbody>
		{#each visible as song (song.id)}
			<!-- The whole row opens the song by mouse. The keyboard uses the title button in it. -->
			<tr onclick={() => onOpen(song)} data-testid="score-song-row">
				<td>
					<div class="song" title={song.artist}>
						<Cover url={song.coverUrl} />
						<button class="title">{song.title}</button>
						{#if song.linked === false}
							<span class="unlinked" title={labels.notLinked}>
								<CloudOff size={18} role="img" aria-label={labels.notLinked} />
							</span>
						{/if}
					</div>
				</td>
				{#each { length: OTHER_COLUMN }, index (index)}
					{@const chart = chartInColumn(song, index + 1)}
					<td>
						{#if chart && isCleared(chart)}
							<div
								class="record"
								style:--r="var(--score-rank-{chart.bestRank})"
								title="{chart.label} {formatLevel(chart.level)}"
							>
								{#if chart.bestRank}<RankBadge rank={chart.bestRank} />{/if}
								<b>
									{formatRate(chart.bestRate ?? 0)}<span class="percent">%</span>
								</b>
								{#if isExcellent(chart)}
									<img
										class="combo-mark"
										src={markArt.excellent}
										alt={labels.excellent}
									/>
								{:else if chart.fullCombo}
									<img
										class="combo-mark"
										src={markArt.fullCombo}
										alt={labels.fullCombo}
									/>
								{/if}
							</div>
						{:else if chart}
							<span
								class="no-record"
								role="img"
								aria-label={chart.plays > 0 ? labels.failed : labels.notPlayed}
								title="{chart.label} {formatLevel(chart.level)}"
							></span>
						{/if}
					</td>
				{/each}
			</tr>
		{/each}
	</tbody>
</table>

{#if visible.length === 0}
	<p class="score-empty">{songs.length === 0 ? labels.noPlays : labels.noMatch}</p>
{/if}

<style>
	.tools {
		display: flex;
		align-items: center;
		gap: 12px;
		margin-bottom: 16px;
	}

	.search {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 300px;
		height: 46px;
		padding: 0 15px;
		border: 1px solid #35507f;
		background: #0d1529;
		font-size: 16px;
	}

	.search :global(svg) {
		flex: none;
		color: var(--score-cyan);
	}

	.search input {
		flex: 1;
		min-width: 0;
		color: var(--score-bright);
		outline: 0;
		appearance: none;
	}

	.search:focus-within {
		border-color: var(--score-cyan);
	}

	.count {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-left: auto;
		color: var(--score-bright);
		font: 700 20px var(--score-font-number);
	}

	.count :global(svg) {
		color: var(--score-magenta);
	}

	table {
		width: 100%;
		margin-top: -8px;
		border-collapse: separate;
		border-spacing: 0 8px;
		table-layout: fixed;
	}

	th {
		position: sticky;
		z-index: 3;
		/* The scrolling area starts with this much padding. */
		top: -22px;
		height: 48px;
		padding: 0 10px;
		background: #0c1326;
		text-align: left;
	}

	th:first-child {
		width: 33%;
	}

	th button {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		padding: 5px 13px;
		border: 1px solid color-mix(in srgb, var(--c) 45%, transparent);
		border-radius: 99px;
		background: color-mix(in srgb, var(--c) 17%, transparent);
		color: var(--c);
		font: 700 15px var(--score-font-number);
		white-space: nowrap;
	}

	th button.active {
		background: var(--c);
		color: #0a1122;
	}

	tbody tr {
		cursor: pointer;
	}

	td {
		height: 76px;
		padding: 0 10px;
		background: var(--score-panel);
	}

	td:first-child {
		padding: 0 12px 0 0;
	}

	tbody tr:is(:hover, :focus-within) td {
		background: #1c2d55;
	}

	.song {
		--cover-width: 76px;
		display: flex;
		align-items: center;
		gap: 18px;
		min-width: 0;
	}

	.title {
		display: -webkit-box;
		overflow: hidden;
		color: #fff;
		font: 600 17.5px/1.3 var(--score-font-body);
		overflow-wrap: anywhere;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
	}

	.unlinked {
		flex: none;
		margin-left: auto;
		color: var(--score-unlinked);
	}

	.record {
		position: relative;
		display: flex;
		align-items: center;
		gap: 9px;
	}

	.record b {
		color: var(--r);
		font: 700 21px var(--score-font-number);
	}

	.combo-mark {
		position: absolute;
		left: 34px;
		top: -7px;
		width: 30px;
		height: 35px;
		object-fit: contain;
		filter: drop-shadow(0 1px 4px #000);
	}

	.no-record {
		display: block;
		width: 12px;
		height: 12px;
		margin-left: 19px;
		border: 2px solid #3b4d74;
		border-radius: 50%;
	}

	@container score-view (max-width: 1240px) {
		.record {
			--rank-width: 46px;
			--rank-height: 52px;
		}

		.record b {
			font-size: 18.5px;
		}

		.combo-mark {
			left: 28px;
			width: 26px;
			height: 30px;
		}
	}

	@container score-view (max-width: 1030px) {
		.record {
			--rank-width: 34px;
			--rank-height: 37px;
			gap: 5px;
		}

		.record b {
			font-size: 16px;
		}

		.combo-mark {
			left: 17px;
			width: 22px;
			height: 26px;
		}
	}

	@container score-view (max-width: 860px) {
		.percent {
			display: none;
		}

		.record b {
			font-size: 15px;
		}

		td {
			padding: 0 6px;
		}

		th button {
			padding: 4px 8px;
			font-size: 12.5px;
		}
	}

	@container score (max-width: 700px) {
		.search {
			flex: 1;
			width: auto;
		}

		table {
			border-spacing: 0 6px;
		}

		th {
			position: static;
			height: 36px;
			padding: 0;
			text-align: center;
		}

		th:first-child {
			width: 150px;
			text-align: left;
		}

		th button {
			padding: 3px 11px;
			font-size: 14px;
		}

		/* Difficulties shrink to their first letter. */
		.difficulty {
			width: 1ch;
			overflow: hidden;
		}

		td {
			height: 62px;
			padding: 0 1px;
		}

		td:first-child {
			padding: 0 6px 0 0;
		}

		.song {
			--cover-width: 46px;
			--cover-height: 62px;
			gap: 8px;
		}

		.title {
			font-size: 12.5px;
			line-height: 1.25;
		}

		.record {
			--rank-width: 35px;
			--rank-height: 39px;
			flex-direction: column;
			gap: 2px;
		}

		.record b {
			font-size: 12.5px;
			line-height: 1;
		}

		.combo-mark {
			left: 50%;
			top: -5px;
			width: 19px;
			height: 22px;
			margin-left: 8px;
		}

		.no-record {
			margin: 0 auto;
		}
	}
</style>
