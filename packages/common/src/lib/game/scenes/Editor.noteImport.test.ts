import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Editor } from './Editor';
import { Preview } from './Preview';
import { EventBus } from '../EventBus';
import EventType from '../EventType';

// Integration coverage for the NOTE_IMPORT -> Preview-stop -> Editor-restart
// path. Unlike Editor.test.ts, nothing here mocks the EventBus, the stores or
// the Preview module: the real bus delivers the real event into the real
// scene listener. Only the Phaser Scene plugin is faked (vitest aliases
// 'phaser' to __mocks__/phaser.ts); its paused/active/stopped queries are
// backed by a small state machine so stop() has observable lifecycle effects.

type SceneLife = 'active' | 'paused' | 'stopped';

describe('Editor NOTE_IMPORT preview stop', () => {
	let editorScene: Editor;
	let scene: any;
	let sceneStates: Map<string, SceneLife>;
	let gameContainer: HTMLElement;

	beforeEach(() => {
		vi.clearAllMocks();

		gameContainer = document.createElement('div');
		gameContainer.id = 'game-container';
		document.body.appendChild(gameContainer);
		vi.spyOn(document, 'getElementById').mockReturnValue(gameContainer);

		editorScene = new Editor();
		// Drawing internals are unrelated to the import path.
		(editorScene as any).drawPanel = vi.fn();
		(editorScene as any).drawNotes = vi.fn();

		// Stateful stand-in for the SceneManager plugin.
		sceneStates = new Map<string, SceneLife>([[Preview.key, 'paused']]);
		scene = editorScene.scene as any;
		scene.isActive = vi.fn((key: string) => sceneStates.get(key) === 'active');
		scene.isPaused = vi.fn((key: string) => sceneStates.get(key) === 'paused');
		scene.pause = vi.fn((key: string) => {
			if (sceneStates.get(key) === 'active') sceneStates.set(key, 'paused');
		});
		scene.resume = vi.fn((key: string) => {
			if (sceneStates.get(key) === 'paused') sceneStates.set(key, 'active');
		});
		scene.stop = vi.fn((key: string) => {
			sceneStates.set(key, 'stopped');
		});
		// scene.restart stays the mock recorder: Editor.restart() -> tearDown()
		// -> this.scene.restart(data) is the ordering boundary under test.

		editorScene.create();
	});

	afterEach(() => {
		// tearDown removes the real EventBus listeners create() registered.
		editorScene?.shutdown();
		document.body.removeChild(gameContainer);
		vi.restoreAllMocks();
	});

	it('stops a paused Preview before restarting the Editor on NOTE_IMPORT', () => {
		// The real listener path: create() registered handleNoteImport on the bus.
		expect(EventBus.listenerCount(EventType.NOTE_IMPORT)).toBeGreaterThan(0);

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		// The paused Preview was stopped, not left resumable with stale audio.
		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(vi.mocked(scene.stop).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(scene.restart).mock.invocationCallOrder[0]
		);
		// A stopped scene does not come back through resume().
		scene.resume(Preview.key);
		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(scene.isPaused(Preview.key)).toBe(false);
		expect(scene.isActive(Preview.key)).toBe(false);
		// The real restart ran tearDown: the scene's bus listeners are gone.
		expect(EventBus.listenerCount(EventType.NOTE_IMPORT)).toBe(0);
	});

	it('stops an active Preview before restarting on NOTE_IMPORT', () => {
		sceneStates.set(Preview.key, 'active');

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(vi.mocked(scene.stop).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(scene.restart).mock.invocationCallOrder[0]
		);
	});

	it('does not stop Preview when it is already stopped', () => {
		sceneStates.set(Preview.key, 'stopped');

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		expect(scene.stop).not.toHaveBeenCalled();
		expect(scene.restart).toHaveBeenCalled();
	});
});
