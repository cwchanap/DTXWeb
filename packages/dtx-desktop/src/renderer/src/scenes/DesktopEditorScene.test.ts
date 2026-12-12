import { describe, expect, it, vi } from 'vitest';
import { DesktopEditorScene } from './DesktopEditorScene';

vi.mock('@dtx/common/game', () => ({
	Editor: class {
		scale!: { width: number };
		laneConfigs = new Array(14);
		cellWidth = 50;
		get offsetX() {
			return (this.scale.width - this.cellWidth * this.laneConfigs.length) / 2;
		}
		drawPanel() {}
	}
}));

describe('Desktop editor typography', () => {
	it.each([556, 640, 880])('keeps measure labels outside the lanes at %i px', (width) => {
		const scene = new DesktopEditorScene();
		const text = { setOrigin: vi.fn().mockReturnThis() };
		const add = vi.fn(
			(_x: number, _y: number, _value: string, _style: { fontSize: string }) => text
		);
		Object.assign(scene, {
			scale: { width },
			add: { text: add },
			panelContainer: { add: vi.fn(), getByName: vi.fn() }
		});
		scene.drawPanel();
		scene['drawMeasureLabel'](12, 400);
		const [x, , label, style] = add.mock.calls[0];
		expect(label).toBe('012');
		expect(x).toBeLessThan(scene.offsetX);
		expect(x).toBeGreaterThanOrEqual(24);
		expect(style.fontSize).toBe('13px');
	});
});
