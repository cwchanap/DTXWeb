import type { MedalKind } from './stats';
import type { ScoreRank } from './types';
import markExcellent from './art/mark-excellent.webp';
import markFullCombo from './art/mark-full-combo.webp';
import medalClear from './art/medal-clear.webp';
import medalExcellent from './art/medal-excellent.webp';
import medalFullCombo from './art/medal-full-combo.webp';
import medalSkill from './art/medal-skill.webp';
import rankA from './art/rank-a.webp';
import rankB from './art/rank-b.webp';
import rankC from './art/rank-c.webp';
import rankD from './art/rank-d.webp';
import rankE from './art/rank-e.webp';
import rankS from './art/rank-s.webp';
import rankSS from './art/rank-ss.webp';

export const rankArt: Record<ScoreRank, string> = {
	SS: rankSS,
	S: rankS,
	A: rankA,
	B: rankB,
	C: rankC,
	D: rankD,
	E: rankE
};

export const medalArt: Record<MedalKind, string> = {
	clear: medalClear,
	fullCombo: medalFullCombo,
	excellent: medalExcellent
};

/** The middle of a medal, for the corner of a rank badge. */
export const markArt = { fullCombo: markFullCombo, excellent: markExcellent };

export const skillArt = medalSkill;
