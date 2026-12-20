import { describe, it, expect, vi, beforeEach } from 'vitest';
import { config } from './main';

describe('main game configuration', () => {
	describe('scene management', () => {
		it('should include all required scenes in correct order', () => {
			const sceneClasses = config.scene as Phaser.Types.Scenes.SceneType[];
			expect(sceneClasses.length).toBe(3);
			expect((sceneClasses[0] as any).name).toBe('Preloader'); // First scene must be Preloader
			expect((sceneClasses[1] as any).name).toBe('Editor');
			expect((sceneClasses[2] as any).name).toBe('Preview');
		});

		it('should have game configuration with expected dimensions and styling', () => {
			expect(config.width).toBe(960);
			expect(config.height).toBe(1080);
			expect(config.parent).toBe('game-container');
			expect(config.backgroundColor).toBe('#444B4B');
		});
	});
});

// ── main.svelte component tests ──────────────────────────────────────────────

vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

const { mockEventBus } = vi.hoisted(() => {
	const mockEventBus = {
		on: vi.fn(),
		off: vi.fn(),
		emit: vi.fn()
	};
	return { mockEventBus };
});

vi.mock('./EventBus', () => ({ EventBus: mockEventBus }));

import { render } from '@testing-library/svelte';
import MainGame, { type TPhaserRef } from './main.svelte';

describe('main.svelte component', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('renders the game container div', () => {
		render(MainGame);
		expect(document.getElementById('game-container')).toBeInTheDocument();
	});

	it('initialises Phaser.Game on mount', () => {
		render(MainGame);
		expect(Phaser.Game).toHaveBeenCalled();
	});

	it('registers SCENE_READY listener on EventBus on mount', () => {
		render(MainGame);
		expect(mockEventBus.on).toHaveBeenCalled();
	});

	it('sets phaserRef.scene when SCENE_READY fires', () => {
		const phaserRef: TPhaserRef = { game: null, scene: null };
		render(MainGame, { props: { phaserRef } });

		const sceneReadyCall = mockEventBus.on.mock.calls.find(
			(call) => call[0] === 'current-scene-ready'
		);
		const [, sceneReadyCallback] = sceneReadyCall!;
		const mockScene = { key: 'Editor' };
		sceneReadyCallback(mockScene);

		expect(phaserRef.scene).toBe(mockScene);
	});

	it('sets phaserRef.game after mount', () => {
		const phaserRef: TPhaserRef = { game: null, scene: null };
		render(MainGame, { props: { phaserRef } });
		expect(phaserRef.game).not.toBeNull();
	});

	it('destroys the Phaser game and removes the SCENE_READY listener on unmount', () => {
		const phaserRef: TPhaserRef = { game: null, scene: null };
		const { unmount } = render(MainGame, { props: { phaserRef } });
		const game = phaserRef.game;
		expect(game).not.toBeNull();

		unmount();

		expect(game?.destroy).toHaveBeenCalledWith(true);
		expect(mockEventBus.off).toHaveBeenCalledWith('current-scene-ready', expect.any(Function));
		expect(phaserRef.game).toBeNull();
		expect(phaserRef.scene).toBeNull();
	});
});
