export const formatLevel = (level: number | null): string => level?.toFixed(2) ?? '–';

/** The game rounds 83.87499999999999 up, as it only looks at 15 digits. */
export const formatRate = (rate: number): string => (rate + 1e-9).toFixed(2);

export const formatCount = (value: number): string => value.toLocaleString('en-US');

export const formatSkill = (skill: number): string =>
	skill.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
