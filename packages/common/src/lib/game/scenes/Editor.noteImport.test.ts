import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import EventEmitter from 'eventemitter3';
import Phaser from 'phaser';
import { Editor } from './Editor';
import { Preview } from './Preview';
import { EventBus } from '../EventBus';
import EventType from '../EventType';
import { DTXFile } from '../../chart/dtx';
import store from '../../store';
import { setFileProvider } from '../../services/fileProvider';

// Integration coverage for the NOTE_IMPORT -> Preview-stop -> Editor-restart
// path. Nothing here mocks the EventBus, the stores or the Preview module:
// the real bus delivers the real event into the real Editor listener, and
// stopping Preview drives a real Preview instance's real shutdown() through
// its real SHUTDOWN lifecycle listener. Only the Phaser Scene plugin is
// faked (vitest aliases 'phaser' to __mocks__/phaser.ts); its
// paused/active/stopped queries are backed by a small state machine, and the
// mock scene-events emitter (inert vi.fn()s) is swapped for a real
// eventemitter3 so events.emit('shutdown') reaches BaseGame's listener.

// 'loading' stands in for any live non-RUNNING/PAUSED state (LOADING while
// preload() runs, CREATING, ...); 'stopped' covers SHUTDOWN and never-started.
type SceneLife = 'active' | 'paused' | 'loading' | 'stopped';

const chartText = '#TITLE: Preview Stop\n#ARTIST: Tester\n#BPM: 120\n#DLEVEL: 5\n';

describe('Editor NOTE_IMPORT preview stop', () => {
	let editorScene: Editor;
	let previewScene: Preview;
	let scene: any;
	let previewEvents: EventEmitter;
	let sceneStates: Map<string, SceneLife>;
	let gameContainer: HTMLElement;
	let fakeAudio: { stop: ReturnType<typeof vi.fn>; play: ReturnType<typeof vi.fn> };
	let inflightCancel: ReturnType<typeof vi.fn>;
	let tween: { stop: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
	let lifecycleGenerationBefore: number;

	beforeEach(async () => {
		vi.clearAllMocks();
		// Static launch state survives between tests; a leftover pending boot
		// would be consumed by this test's first create().
		Preview.pendingBoot = null;
		setFileProvider({
			getFile: vi.fn(async () => undefined),
			setFile: vi.fn(async () => true),
			removeFile: vi.fn(async () => true),
			clearFiles: vi.fn(async () => true),
			getFileKeys: vi.fn(async () => [])
		});

		gameContainer = document.createElement('div');
		gameContainer.id = 'game-container';
		document.body.appendChild(gameContainer);
		vi.spyOn(document, 'getElementById').mockReturnValue(gameContainer);

		// A real parsed chart so Preview's timing input is realistic.
		const dtx = new DTXFile(chartText);
		await dtx.parse();
		store.currentDtxFile.set(dtx);

		// --- Real Preview scene -------------------------------------------------
		previewScene = new Preview();
		// The mock's scene event emitter is inert; BaseGame.init() registers
		// the SHUTDOWN/DESTROY listeners that drive shutdown(), so give the
		// instance a real emitter before init().
		previewEvents = new EventEmitter();
		(previewScene as any).events = previewEvents;
		// Drawing internals are unrelated to the lifecycle under test; the
		// stubbed drawPanel still wires the panelContainer the tween needs.
		const panelContainer = {
			setPosition: vi.fn(),
			setScale: vi.fn(),
			add: vi.fn(),
			removeAll: vi.fn(),
			list: []
		};
		(previewScene as any).drawPanel = vi.fn(() => {
			(previewScene as any).panelContainer = panelContainer;
		});
		(previewScene as any).drawNotes = vi.fn();
		(previewScene as any).drawGridLines = vi.fn();

		previewScene.init({
			measureCount: 4,
			notes: {},
			bpm: 120,
			bpmNotes: {},
			startMeasure: 0
		});
		await previewScene.create();
		// Let the async sound-setup chain finish so the preview tween exists.
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Seed observable stale state: playing audio, an in-flight chip load.
		fakeAudio = { stop: vi.fn(), play: vi.fn() };
		(previewScene as any).playingAudio = [fakeAudio];
		inflightCancel = vi.fn();
		(previewScene as any).inflightLoads.set('stale-chip', {
			file: new File(['x'], 'stale.wav'),
			promise: Promise.resolve(),
			cancel: inflightCancel
		});
		tween = (previewScene as any).previewTween;
		expect(tween).toBeTruthy();
		lifecycleGenerationBefore = (previewScene as any).lifecycleGeneration;
		// schedulePreviewAudio already cleared events once; isolate shutdown's call.
		(previewScene as any).time.removeAllEvents.mockClear();

		// --- Real Editor scene --------------------------------------------------
		editorScene = new Editor();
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
			// SceneManager.stop() no-ops on SHUTDOWN scenes and missing keys;
			// a queued stop for either is inert, which is what lets the Editor
			// queue one unconditionally.
			const life = sceneStates.get(key);
			if (life === undefined || life === 'stopped') return;
			sceneStates.set(key, 'stopped');
			if (key === Preview.key) {
				// Real Phaser SceneManager.stop() emits SHUTDOWN on the scene's
				// own emitter; emit the same event on the real emitter so the
				// real BaseGame listener runs the real Preview.shutdown().
				previewEvents.emit(Phaser.Scenes.Events.SHUTDOWN);
			}
		});
		// scene.restart stays the mock recorder: Editor.restart() -> tearDown()
		// -> this.scene.restart(data) is the ordering boundary under test.

		editorScene.create();
	});

	afterEach(() => {
		// tearDown removes the real EventBus listeners create() registered.
		editorScene?.shutdown();
		previewScene?.shutdown();
		document.body.removeChild(gameContainer);
		vi.restoreAllMocks();
	});

	it('stops a paused Preview, running its real shutdown, before restarting the Editor', () => {
		// The real listener path: create() registered handleNoteImport on the bus.
		expect(EventBus.listenerCount(EventType.NOTE_IMPORT)).toBeGreaterThan(0);
		// Preview registered its own bus handlers in create().
		expect(EventBus.listenerCount(EventType.RESUME_PREVIEW)).toBeGreaterThan(0);

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		// The paused Preview was stopped through the real lifecycle.
		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(vi.mocked(scene.stop).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(scene.restart).mock.invocationCallOrder[0]
		);

		// Real Preview.shutdown() effects: stale audio stopped, tween killed,
		// scheduled events cleared, in-flight loads cancelled, subscriptions
		// and bus listeners removed.
		expect(fakeAudio.stop).toHaveBeenCalled();
		expect(tween.stop).toHaveBeenCalled();
		expect(tween.destroy).toHaveBeenCalled();
		expect((previewScene as any).time.removeAllEvents).toHaveBeenCalled();
		expect(inflightCancel).toHaveBeenCalled();
		expect((previewScene as any).lifecycleGeneration).toBe(lifecycleGenerationBefore + 1);
		expect((previewScene as any).isInitialized).toBe(false);
		expect((previewScene as any).storeUnsubscribe).toBeNull();
		expect((previewScene as any).unsubscribePlaySpeed).toBeNull();
		expect(EventBus.listenerCount(EventType.RESUME_PREVIEW)).toBe(0);
		expect(EventBus.listenerCount(EventType.NOTE_IMPORT)).toBe(0);
	});

	it('stops an active Preview before restarting on NOTE_IMPORT', () => {
		sceneStates.set(Preview.key, 'active');

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(fakeAudio.stop).toHaveBeenCalled();
		expect(tween.destroy).toHaveBeenCalled();
		expect(vi.mocked(scene.stop).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(scene.restart).mock.invocationCallOrder[0]
		);
	});

	it('stops a Preview still in preload() before restarting on NOTE_IMPORT', () => {
		// A Preview launched moments ago sits in LOADING while its texture
		// loads finish: isActive()/isPaused() both report false, so without a
		// status check the import restart leaves it alive — the delayed
		// preload then completes into create() -> startPreview() and plays the
		// previous chart's timing over the new one.
		sceneStates.set(Preview.key, 'loading');

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(vi.mocked(scene.stop).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(scene.restart).mock.invocationCallOrder[0]
		);
		// The real SHUTDOWN listener ran Preview.shutdown().
		expect((previewScene as any).isInitialized).toBe(false);
	});

	it('queues a Preview stop even while SHUTDOWN, covering a launch still pending in the SceneManager queue', () => {
		// scene.launch() only enqueues a 'start' op — it drains on the next
		// SceneManager update, so getStatus() still reads SHUTDOWN. A status
		// check would skip the stop and the stale boot would reach create() ->
		// startPreview() with the previous chart. queueOp is FIFO, so the
		// unconditional stop lands after the pending start and kills the boot.
		sceneStates.set(Preview.key, 'stopped');
		scene.launch(Preview.key, { notes: {} });

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		expect(scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(vi.mocked(scene.stop).mock.invocationCallOrder[0]).toBeGreaterThan(
			vi.mocked(scene.launch).mock.invocationCallOrder[0]
		);
		// The queued stop is inert on a SHUTDOWN scene: no second shutdown.
		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(fakeAudio.stop).not.toHaveBeenCalled();
		expect(EventBus.listenerCount(EventType.RESUME_PREVIEW)).toBeGreaterThan(0);
	});

	it('queues an inert Preview stop when it is already stopped', () => {
		sceneStates.set(Preview.key, 'stopped');

		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		// SceneManager.stop() no-ops on SHUTDOWN, so queueing one unconditionally
		// is safe and keeps the pending-launch case covered.
		expect(scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(scene.restart).toHaveBeenCalled();
		// Preview keeps running: its shutdown never ran.
		expect(fakeAudio.stop).not.toHaveBeenCalled();
		expect(EventBus.listenerCount(EventType.RESUME_PREVIEW)).toBeGreaterThan(0);
	});

	it('refuses a queued Preview launch superseded by NOTE_IMPORT before the queue drains', async () => {
		// Phaser's SceneManager drains queueOps FIFO on the next update, but
		// a launch whose preload assets are already texture-cached completes
		// synchronously inside the start op — init -> preload -> create all
		// run before the import's queued stop. Model that here: launch/stop
		// only enqueue, and drainQueue() runs each op with 'start' doing the
		// cached path's synchronous init -> preload -> create.
		const ops: { op: 'start' | 'stop'; key: string; data?: any }[] = [];
		scene.launch = vi.fn((key: string, data?: unknown) => {
			ops.push({ op: 'start', key, data });
		});
		scene.stop = vi.fn((key: string) => {
			ops.push({ op: 'stop', key });
		});
		const drainQueue = () => {
			for (const entry of ops.splice(0)) {
				if (entry.key !== Preview.key) continue;
				if (entry.op === 'start') {
					// SceneManager.start on a SHUTDOWN scene: sys.start ->
					// bootScene -> init -> preload -> (cached loader) -> create,
					// synchronously inside this op.
					previewScene.init(entry.data);
					previewScene.preload();
					void previewScene.create();
					// SceneManager.create marks the scene RUNNING even when the
					// scene's own create() returned early.
					sceneStates.set(Preview.key, 'active');
				} else if (sceneStates.get(Preview.key) !== 'stopped') {
					sceneStates.set(Preview.key, 'stopped');
					previewEvents.emit(Phaser.Scenes.Events.SHUTDOWN);
				}
			}
		};

		// The preview was stopped earlier; Play queues a launch whose status
		// still reads SHUTDOWN until the queue drains. drawPanel is stubbed
		// bare in beforeEach, so seed the panel position handleStartPreview
		// reads to compute startMeasure.
		(editorScene as any).panelContainer = { y: 0 };
		sceneStates.set(Preview.key, 'stopped');
		EventBus.emit(EventType.START_PREVIEW, 120);
		expect(scene.launch).toHaveBeenCalledWith(
			Preview.key,
			expect.objectContaining({ launchId: expect.any(Number) })
		);

		// NOTE_IMPORT lands before the queue drains: it stops the preview
		// and bumps launchSeq, superseding the queued launch.
		(previewScene as any).drawPanel.mockClear();
		(previewScene as any).drawNotes.mockClear();
		const sceneReadySpy = vi.fn();
		EventBus.on(EventType.SCENE_READY, sceneReadySpy);
		EventBus.emit(EventType.NOTE_IMPORT, [], {});

		drainQueue();

		// The stale launch's create() refused to boot: no panel, no notes,
		// no SCENE_READY — even though its start op ran before the stop.
		expect((previewScene as any).drawPanel).not.toHaveBeenCalled();
		expect((previewScene as any).drawNotes).not.toHaveBeenCalled();
		expect(sceneReadySpy).not.toHaveBeenCalledWith(previewScene);
		// The queued stop still shut the scene down.
		expect(sceneStates.get(Preview.key)).toBe('stopped');
		expect(fakeAudio.stop).toHaveBeenCalled();

		// A later Play re-stamps the new generation and boots normally.
		// NOTE_IMPORT's restart() ran tearDown(), which removed the bus
		// listeners; the mock scene.restart doesn't re-run create(), so do
		// it here to model the restarted Editor scene registering its
		// handlers again.
		(previewScene as any).drawPanel.mockClear();
		(previewScene as any).drawNotes.mockClear();
		sceneReadySpy.mockClear();
		editorScene.create();
		sceneStates.set(Preview.key, 'stopped');
		EventBus.emit(EventType.START_PREVIEW, 120);
		drainQueue();

		expect((previewScene as any).drawPanel).toHaveBeenCalled();
		expect((previewScene as any).drawNotes).toHaveBeenCalled();
		expect(sceneReadySpy).toHaveBeenCalledWith(previewScene);
	});

	it('lets Play→Stop→Play during the first preload coalesce onto the in-flight boot', async () => {
		// SceneManager.start() no-ops while the scene is still booting
		// (status INIT..CREATING), so a second Play inside the first preload
		// never reaches init/create — the first boot MUST be allowed to
		// finish. launchSeq is a chart-generation token bumped only by
		// NOTE_IMPORT; bumping it per launch would strand that boot on a
		// superseded id and leave the scene blank.
		const ops: { op: 'start' | 'stop'; key: string; data?: any }[] = [];
		scene.launch = vi.fn((key: string, data?: unknown) => {
			ops.push({ op: 'start', key, data });
		});
		scene.stop = vi.fn((key: string) => {
			ops.push({ op: 'stop', key });
		});
		// drainQueue models SceneManager.processQueue + bootScene: a 'start'
		// op on a still-booting scene is a Phaser no-op; on a stopped scene
		// it runs init -> preload, and with async assets create() is deferred
		// until the loader completes (finishBoot below).
		const drainQueue = () => {
			for (const entry of ops.splice(0)) {
				if (entry.key !== Preview.key) continue;
				if (entry.op === 'start') {
					const life = sceneStates.get(Preview.key);
					if (life === 'loading' || life === 'active' || life === 'paused') continue;
					previewScene.init(entry.data);
					previewScene.preload();
					sceneStates.set(Preview.key, 'loading');
				} else if (sceneStates.get(Preview.key) !== 'stopped') {
					sceneStates.set(Preview.key, 'stopped');
					previewEvents.emit(Phaser.Scenes.Events.SHUTDOWN);
				}
			}
		};

		(editorScene as any).panelContainer = { y: 0 };
		(previewScene as any).drawPanel.mockClear();
		(previewScene as any).drawNotes.mockClear();
		// STOP_PREVIEW reaches Preview's real pausePreview(); the mock tween
		// has no pause(), so give it one.
		(previewScene as any).previewTween = {
			pause: vi.fn(),
			stop: vi.fn(),
			destroy: vi.fn()
		};
		const sceneReadySpy = vi.fn();
		EventBus.on(EventType.SCENE_READY, sceneReadySpy);
		sceneStates.set(Preview.key, 'stopped');

		// Play, Stop, Play — all before the first preload finishes.
		EventBus.emit(EventType.START_PREVIEW, 120);
		EventBus.emit(EventType.STOP_PREVIEW);
		EventBus.emit(EventType.START_PREVIEW, 120);
		expect(scene.launch).toHaveBeenCalledTimes(2);
		drainQueue();

		// The second 'start' op was a Phaser no-op (scene still booting);
		// the first launch's create() must still boot — same chart
		// generation, so the guard does not refuse it.
		await previewScene.create();
		sceneStates.set(Preview.key, 'active');

		expect((previewScene as any).drawPanel).toHaveBeenCalled();
		expect((previewScene as any).drawNotes).toHaveBeenCalled();
		expect(sceneReadySpy).toHaveBeenCalledWith(previewScene);
	});

	it('applies the newest Play payload when a second Play lands during the first preload', async () => {
		// Same ops/drainQueue harness as the coalesce test: a 'start' op on
		// a still-booting scene is a Phaser no-op, so the second Play's
		// launch never reaches init/create — the pending-boot slot must
		// carry its payload to the in-flight boot's create().
		const ops: { op: 'start' | 'stop'; key: string; data?: any }[] = [];
		scene.launch = vi.fn((key: string, data?: unknown) => {
			ops.push({ op: 'start', key, data });
		});
		scene.stop = vi.fn((key: string) => {
			ops.push({ op: 'stop', key });
		});
		const drainQueue = () => {
			for (const entry of ops.splice(0)) {
				if (entry.key !== Preview.key) continue;
				if (entry.op === 'start') {
					const life = sceneStates.get(Preview.key);
					if (life === 'loading' || life === 'active' || life === 'paused') continue;
					previewScene.init(entry.data);
					previewScene.preload();
					sceneStates.set(Preview.key, 'loading');
				} else if (sceneStates.get(Preview.key) !== 'stopped') {
					sceneStates.set(Preview.key, 'stopped');
					previewEvents.emit(Phaser.Scenes.Events.SHUTDOWN);
				}
			}
		};

		(editorScene as any).panelContainer = { y: 0 };
		(previewScene as any).drawPanel.mockClear();
		(previewScene as any).drawNotes.mockClear();
		// STOP_PREVIEW reaches Preview's real pausePreview(); give the mock
		// tween the pause() it calls.
		(previewScene as any).previewTween = {
			pause: vi.fn(),
			stop: vi.fn(),
			destroy: vi.fn()
		};
		const sceneReadySpy = vi.fn();
		EventBus.on(EventType.SCENE_READY, sceneReadySpy);
		sceneStates.set(Preview.key, 'stopped');

		// Play at 120, Stop, Play at 150 — all inside the first preload.
		// init() only ever sees the first payload; create() must apply the
		// newest one or the preview plays the stale BPM.
		EventBus.emit(EventType.START_PREVIEW, 120);
		EventBus.emit(EventType.STOP_PREVIEW);
		EventBus.emit(EventType.START_PREVIEW, 150);
		drainQueue();
		expect((previewScene as any).bpm).toBe(120);

		await previewScene.create();
		sceneStates.set(Preview.key, 'active');

		expect((previewScene as any).bpm).toBe(150);
		expect(Preview.pendingBoot).toBeNull();
		expect((previewScene as any).drawPanel).toHaveBeenCalled();
		expect((previewScene as any).drawNotes).toHaveBeenCalled();
		expect(sceneReadySpy).toHaveBeenCalledWith(previewScene);
	});

	it('suppresses a pending boot when the latest transport action is Stop', async () => {
		// Play then Stop inside the first preload: the booting scene has no
		// bus listeners yet, so pausePreview cannot reach it — the
		// pending-boot cancel is the only signal, and create() must turn it
		// into a self-stop instead of starting playback after a Stop.
		const ops: { op: 'start' | 'stop'; key: string; data?: any }[] = [];
		scene.launch = vi.fn((key: string, data?: unknown) => {
			ops.push({ op: 'start', key, data });
		});
		scene.stop = vi.fn((key: string) => {
			ops.push({ op: 'stop', key });
		});
		const drainQueue = () => {
			for (const entry of ops.splice(0)) {
				if (entry.key !== Preview.key) continue;
				if (entry.op === 'start') {
					const life = sceneStates.get(Preview.key);
					if (life === 'loading' || life === 'active' || life === 'paused') continue;
					previewScene.init(entry.data);
					previewScene.preload();
					sceneStates.set(Preview.key, 'loading');
				} else if (sceneStates.get(Preview.key) !== 'stopped') {
					sceneStates.set(Preview.key, 'stopped');
					previewEvents.emit(Phaser.Scenes.Events.SHUTDOWN);
				}
			}
		};

		(editorScene as any).panelContainer = { y: 0 };
		(previewScene as any).drawPanel.mockClear();
		(previewScene as any).drawNotes.mockClear();
		(previewScene as any).previewTween = {
			pause: vi.fn(),
			stop: vi.fn(),
			destroy: vi.fn()
		};
		const sceneReadySpy = vi.fn();
		EventBus.on(EventType.SCENE_READY, sceneReadySpy);
		sceneStates.set(Preview.key, 'stopped');

		EventBus.emit(EventType.START_PREVIEW, 120);
		EventBus.emit(EventType.STOP_PREVIEW);
		drainQueue();
		await previewScene.create();

		// Boot suppressed: the scene stopped itself, nothing was drawn and
		// playback was never armed, and the slot was consumed.
		expect(previewScene.scene.stop).toHaveBeenCalledWith(Preview.key);
		expect(Preview.pendingBoot).toBeNull();
		expect((previewScene as any).drawPanel).not.toHaveBeenCalled();
		expect((previewScene as any).drawNotes).not.toHaveBeenCalled();
		expect(sceneReadySpy).not.toHaveBeenCalledWith(previewScene);

		// The self-stop drained to SHUTDOWN; a later Play boots normally.
		sceneStates.set(Preview.key, 'stopped');
		EventBus.emit(EventType.START_PREVIEW, 120);
		drainQueue();
		await previewScene.create();
		sceneStates.set(Preview.key, 'active');

		expect((previewScene as any).drawPanel).toHaveBeenCalled();
		expect(sceneReadySpy).toHaveBeenCalledWith(previewScene);
	});
});
