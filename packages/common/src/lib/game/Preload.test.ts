import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Preloader } from './Preload';
import { Editor } from './scenes/Editor';

describe('Preloader', () => {
	let preloader: Preloader;
	let mockLoad: any;
	let mockScene: any;
	let mockAdd: any;

	beforeEach(() => {
		vi.clearAllMocks();

		// Mock load object with event handling
		mockLoad = {
			on: vi.fn().mockImplementation((event, callback) => {
				if (event === 'complete') {
					// Store the callback for manual triggering in tests
					mockLoad._completeCallback = callback;
				}
				return mockLoad;
			}),
			_completeCallback: null,
			_triggerComplete: () => {
				if (mockLoad._completeCallback) {
					mockLoad._completeCallback();
				}
			}
		};

		// Mock scene management
		mockScene = {
			start: vi.fn(),
			key: 'Preloader'
		};

		// Mock add object for text creation
		mockAdd = {
			text: vi.fn().mockReturnValue({
				setOrigin: vi.fn().mockReturnThis(),
				setText: vi.fn().mockReturnThis()
			})
		};

		preloader = new Preloader();
		preloader.load = mockLoad;
		preloader.scene = mockScene;
		preloader.add = mockAdd;
	});

	describe('scene transition logic', () => {
		it('should start the Editor scene directly when loading completes', () => {
			preloader.init();
			mockLoad._triggerComplete();

			expect(mockScene.start).toHaveBeenCalledWith(Editor.key);
			expect(mockScene.start).toHaveBeenCalledTimes(1);
		});

		it('should only start the scene on the complete event', () => {
			preloader.init();

			expect(mockScene.start).not.toHaveBeenCalled();
		});
	});

	describe('preload', () => {
		it('should execute without errors', () => {
			expect(() => preloader.preload()).not.toThrow();
		});
	});

	describe('create', () => {
		it('should add text to the scene', () => {
			preloader.create();
			expect(mockAdd.text).toHaveBeenCalledWith(20, 20, 'Loading game...');
		});
	});

	describe('error handling', () => {
		it('should handle scene.start errors', () => {
			mockScene.start.mockImplementation(() => {
				throw new Error('Scene start error');
			});

			preloader.init();

			expect(() => mockLoad._triggerComplete()).toThrow('Scene start error');
		});
	});
});
