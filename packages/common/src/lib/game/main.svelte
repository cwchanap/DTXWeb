<script module lang="ts">
	import type { Game, Scene } from 'phaser';

	export type TPhaserRef = {
		game: Game | null;
		scene: Scene | null;
	};
</script>

<script lang="ts">
	import { onMount } from 'svelte';
	import { EventBus } from './EventBus';
	import Phaser from 'phaser';
	import { config } from './main';
	import EventType from './EventType';

	const StartGame = (parent: string) => {
		return new Phaser.Game({ ...config, parent: parent });
	};

	interface Props {
		phaserRef?: TPhaserRef;
	}

	let { phaserRef = $bindable({ game: null, scene: null }) }: Props = $props();

	onMount(() => {
		phaserRef.game = StartGame('game-container');
		const handleSceneReady = (scene_instance: Scene) => {
			phaserRef.scene = scene_instance;
		};
		EventBus.on(EventType.SCENE_READY, handleSceneReady);
		return () => {
			EventBus.off(EventType.SCENE_READY, handleSceneReady);
			phaserRef.scene = null;
			// destroy(true) also removes the canvas element; Phaser defers the
			// actual teardown to the game's next step.
			phaserRef.game?.destroy(true);
			phaserRef.game = null;
		};
	});
</script>

<div id="game-container"></div>
