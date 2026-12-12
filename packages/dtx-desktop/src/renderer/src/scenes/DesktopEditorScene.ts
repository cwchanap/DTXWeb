import { Editor, type LaneConfig } from '@dtx/common/game';

const mono = '"JetBrains Mono", monospace';

// The desktop dock can leave less space than the standard 700 px chart.
// Keep the numbers in their own margin, clear of editable chips.
export class DesktopEditorScene extends Editor {
	override drawPanel() {
		this.cellWidth = Math.min(
			50,
			Math.floor((this.scale.width - 80) / this.laneConfigs.length)
		);
		super.drawPanel();
	}

	protected override styleGridLines(
		cell: Phaser.GameObjects.Graphics,
		beat: Phaser.GameObjects.Graphics,
		measure: Phaser.GameObjects.Graphics,
		vertical?: Phaser.GameObjects.Graphics
	) {
		vertical?.lineStyle(1, 0x6c6a89, 0.8);
		cell.lineStyle(1, 0x6c6a89, 0.45);
		beat.lineStyle(2, 0x6c6a89, 0.7);
		measure.lineStyle(2, 0xb4b3cf, 0.9);
	}

	protected override drawMeasureLabel(measure: number, yStart: number) {
		const label = this.add
			.text(this.offsetX - 10, yStart - 12, String(measure).padStart(3, '0'), {
				fontFamily: mono,
				fontSize: '13px',
				color: '#b4b3cf',
				resolution: 2
			})
			.setOrigin(1, 0.5);
		this.panelContainer.add(label);
	}

	protected override noteLabelStyle(lane: LaneConfig, stacked: boolean) {
		const [r, g, b] = [lane.noteColor >> 16, (lane.noteColor >> 8) & 255, lane.noteColor & 255];
		// Relative luminance selects the higher contrast ink on each lane color.
		const [red, green, blue] = [r, g, b].map((value) => {
			const s = value / 255;
			return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
		});
		return {
			fontFamily: mono,
			fontSize: stacked ? '12px' : '14px',
			fontStyle: 'bold',
			color: red * 0.2126 + green * 0.7152 + blue * 0.0722 > 0.179 ? '#090912' : '#ffffff',
			resolution: 2
		};
	}

	protected override laneLabelStyle = {
		fontFamily: mono,
		fontSize: '13px',
		fontStyle: 'bold',
		color: '#e5e4f6',
		resolution: 2
	};
}
