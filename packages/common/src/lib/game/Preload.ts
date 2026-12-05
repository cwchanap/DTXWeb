import Phaser from 'phaser';
import { Editor } from './scenes/Editor';

export class Preloader extends Phaser.Scene {
	constructor() {
		super('Preloader');
	}

	init() {
		this.load.on('complete', () => {
			this.scene.start(Editor.key);
		});
	}

	preload() {
		// this.load.image('background', 'assets/background.png');
		// this.load.image('logo', 'assets/logo.png');
	}

	create() {
		this.add.text(20, 20, 'Loading game...');
	}
}
