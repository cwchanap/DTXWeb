export const formatLevel = (level: number | null): string => level?.toFixed(2) ?? '–';

export const formatRate = (rate: number): string => rate.toFixed(2);

export const formatCount = (value: number): string => value.toLocaleString('en-US');

export const formatSkill = (skill: number): string =>
	skill.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
