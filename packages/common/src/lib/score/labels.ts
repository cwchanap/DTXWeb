import type { ScoreLocale } from './types';

const en = {
	pages: 'Score pages',
	overview: 'Overview',
	songs: 'Songs',
	skillPage: 'Skill 50',
	skill: 'SKILL',
	skillHint: 'Sum of your 50 best songs',
	clear: 'Clear',
	fullCombo: 'Full combo',
	excellent: 'Excellent',
	highestLevel: 'Highest level',
	songCount: 'Songs',
	clearedSongs: 'Cleared songs',
	search: 'Search',
	song: 'Song',
	otherColumn: 'FULL / REAL',
	noMatch: 'No songs found',
	noPlays: 'No plays yet',
	noSkill: 'No songs qualify for Skill 50 yet',
	back: 'Back to songs',
	plays: 'Plays',
	clears: 'Clears',
	highScore: 'High score',
	maxCombo: 'Max combo',
	clearMeter: 'Clear meter',
	notPlayed: 'Not played',
	failed: 'Failed',
	notLinked: 'Not linked to a cloud song'
};

export type ScoreLabels = Record<keyof typeof en, string>;

const ja: ScoreLabels = {
	pages: 'スコアのページ',
	overview: '概要',
	songs: '曲一覧',
	skillPage: 'スキル対象曲',
	skill: 'スキル',
	skillHint: '上位50曲の合計',
	clear: 'クリア',
	fullCombo: 'フルコンボ',
	excellent: 'エクセレント',
	highestLevel: '最高難易度',
	songCount: '曲数',
	clearedSongs: 'クリア曲数',
	search: '検索',
	song: '曲名',
	otherColumn: 'FULL / REAL',
	noMatch: '曲が見つかりません',
	noPlays: 'プレー記録がありません',
	noSkill: 'スキル対象曲はまだありません',
	back: '曲一覧に戻る',
	plays: 'プレー回数',
	clears: 'クリア回数',
	highScore: 'ハイスコア',
	maxCombo: 'MAX COMBO',
	clearMeter: 'クリアメーター',
	notPlayed: '未プレー',
	failed: '失敗',
	notLinked: 'クラウド楽曲に未リンク'
};

export const scoreLabels: Record<ScoreLocale, ScoreLabels> = { en, ja };
