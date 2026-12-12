import { store } from '@dtx/common';
import { Preview, AssetName, EventBus, EventType } from '@dtx/common/game';
import { desktopHost } from '../services/desktopHost';

type SkinAssetResult = {
	success: boolean;
	dataUrl?: string;
};

const readImage = (src: string): Promise<HTMLImageElement> =>
	new Promise((resolve, reject) => {
		const image = new Image();
		image.onload = () => resolve(image);
		image.onerror = () => reject(new Error('Could not decode the preview skin'));
		image.src = src;
	});

const loadSkinImage = async (path: string): Promise<HTMLImageElement> => {
	try {
		const asset = await desktopHost.getSkinAsset<SkinAssetResult>(path);
		if (asset.success && asset.dataUrl) return await readImage(asset.dataUrl);
	} catch (error) {
		console.warn('Could not load native skin asset:', path, error);
	}
	// Vite also ships static/skin with the renderer. Native resource paths
	// can differ between installed bundles and the development checkout.
	return readImage(`/skin/${path}`);
};

export class DesktopPreview extends Preview {
	private skinLoadVersion = 0;

	preload() {
		// The native skin lookup is asynchronous and runs in create().
	}

	async create() {
		const version = ++this.skinLoadVersion;
		try {
			const [pads, chips] = await Promise.all([
				loadSkinImage('default/Graphics/7_pads.png'),
				loadSkinImage('default/Graphics/7_chips_drums.png')
			]);
			if (version !== this.skinLoadVersion) return;
			this.textures.addSpriteSheet(AssetName.LANE_ICONS, pads, {
				frameWidth: 96,
				frameHeight: 96
			});
			this.textures.addImage(AssetName.DRUM_CHIPS, chips);
		} catch (error) {
			if (version !== this.skinLoadVersion) return;
			console.error('Error loading desktop assets:', error);
			store.isPreviewing.set(false);
			EventBus.emit(EventType.STOP_PREVIEW);
			this.scene.stop();
			EventBus.emit(EventType.VALIDATION_ERROR, 'Could not load the preview skin.');
			return;
		}

		// Keep the outer drum lanes visible alongside the dock in smaller windows.
		this.cellWidth = Math.min(
			50,
			Math.floor((this.scale.width - 24) / this.laneConfigs.length)
		);
		await super.create();
	}

	shutdown() {
		this.skinLoadVersion++;
		super.shutdown();
	}
}
