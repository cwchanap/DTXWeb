import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the parent Preview class and AssetName from common
vi.mock('@dtx/common/game', () => {
	const MockPreview = class {
		static key = 'Preview';
		scale = { width: 880 };
		laneConfigs = new Array(12);
		scene = { stop: vi.fn() };
		textures = {
			addSpriteSheet: vi.fn(),
			addImage: vi.fn()
		};

		async create() {}
		shutdown() {}
		preload() {}
	};

	return {
		Preview: MockPreview,
		EventBus: { emit: vi.fn() },
		EventType: { STOP_PREVIEW: 'stop-preview', VALIDATION_ERROR: 'validation-error' },
		AssetName: {
			LANE_ICONS: 'lane-icons',
			DRUM_CHIPS: 'drum-chips'
		}
	};
});

const mockDesktopHost = vi.hoisted(() => ({
	getSkinAsset: vi.fn()
}));

vi.mock('../services/desktopHost', () => ({
	desktopHost: mockDesktopHost
}));

import { EventBus } from '@dtx/common/game';
import { DesktopPreview } from './DesktopPreview';

// Helper to create a mock Image that triggers onload on src assignment
const createSuccessImage = () => {
	const img: {
		onload: (() => void) | null;
		onerror: ((err: unknown) => void) | null;
		_src: string;
		src: string;
	} = {
		onload: null,
		onerror: null,
		_src: '',
		get src() {
			return this._src;
		},
		set src(value: string) {
			this._src = value;
			Promise.resolve().then(() => {
				if (this.onload) this.onload();
			});
		}
	};
	return img;
};

const createErrorImage = (error: unknown = new Error('load failed')) => {
	const img: {
		onload: (() => void) | null;
		onerror: ((err: unknown) => void) | null;
		_src: string;
		src: string;
	} = {
		onload: null,
		onerror: null,
		_src: '',
		get src() {
			return this._src;
		},
		set src(value: string) {
			this._src = value;
			Promise.resolve().then(() => {
				if (this.onerror) this.onerror(error);
			});
		}
	};
	return img;
};

describe('DesktopPreview', () => {
	let scene: DesktopPreview;

	beforeEach(() => {
		vi.clearAllMocks();
		mockDesktopHost.getSkinAsset.mockResolvedValue({
			success: true,
			dataUrl: 'data:image/png;base64,abc'
		});

		// Default Image mock: triggers onload
		// ponytail: vitest 4+ constructable-mock rule — `new Image()`
		vi.spyOn(global, 'Image').mockImplementation(function () {
			return createSuccessImage() as unknown as HTMLImageElement;
		} as unknown as () => HTMLImageElement);

		scene = new DesktopPreview();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('has static key "Preview"', () => {
		expect(DesktopPreview.key).toBe('Preview');
	});

	it('preload() runs without throwing', () => {
		expect(() => scene.preload()).not.toThrow();
	});

	it('create() invokes get-skin-asset for lane icons and drum chips', async () => {
		await scene.create();

		expect(mockDesktopHost.getSkinAsset).toHaveBeenCalledWith('default/Graphics/7_pads.png');
		expect(mockDesktopHost.getSkinAsset).toHaveBeenCalledWith(
			'default/Graphics/7_chips_drums.png'
		);
	});

	it('create() adds spritesheet texture when lane icons load successfully', async () => {
		await scene.create();

		expect(
			(scene as unknown as { textures: { addSpriteSheet: ReturnType<typeof vi.fn> } })
				.textures.addSpriteSheet
		).toHaveBeenCalledWith('lane-icons', expect.anything(), {
			frameWidth: 96,
			frameHeight: 96
		});
	});

	it('create() adds image texture when drum chips load successfully', async () => {
		await scene.create();

		expect(
			(scene as unknown as { textures: { addImage: ReturnType<typeof vi.fn> } }).textures
				.addImage
		).toHaveBeenCalledWith('drum-chips', expect.anything());
	});

	it('uses the bundled renderer images if the native skin is missing', async () => {
		mockDesktopHost.getSkinAsset.mockResolvedValue({ success: false, error: 'Not found' });
		await scene.create();
		expect(scene.textures.addSpriteSheet).toHaveBeenCalledWith(
			'lane-icons',
			expect.objectContaining({ src: '/skin/default/Graphics/7_pads.png' }),
			expect.any(Object)
		);
		expect(scene.textures.addImage).toHaveBeenCalledWith(
			'drum-chips',
			expect.objectContaining({ src: '/skin/default/Graphics/7_chips_drums.png' })
		);
	});

	it('uses the bundled images when native reads reject', async () => {
		mockDesktopHost.getSkinAsset.mockRejectedValue(new Error('Host error'));
		await scene.create();
		expect(scene.textures.addImage).toHaveBeenCalledWith(
			'drum-chips',
			expect.objectContaining({ src: '/skin/default/Graphics/7_chips_drums.png' })
		);
	});

	it('ignores late image loads when the game is destroyed', async () => {
		const creating = scene.create();
		scene.shutdown();
		await creating;
		expect(scene.textures.addImage).not.toHaveBeenCalled();
		expect(scene.textures.addSpriteSheet).not.toHaveBeenCalled();
	});

	it('returns to the editor and reports an error when neither skin can load', async () => {
		vi.mocked(global.Image).mockImplementation(function () {
			return createErrorImage() as unknown as HTMLImageElement;
		} as unknown as () => HTMLImageElement);
		await scene.create();
		expect(EventBus.emit).toHaveBeenCalledWith('stop-preview');
		expect(EventBus.emit).toHaveBeenCalledWith(
			'validation-error',
			expect.stringMatching(/skin/i)
		);
	});
});
