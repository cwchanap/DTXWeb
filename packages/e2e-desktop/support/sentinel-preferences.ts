export type PreferencesShape = {
	detailPaneWidth: number;
	detailPaneVisible: boolean;
};

export const SENTINEL_PREFERENCES = {
	detailPaneWidth: 537,
	detailPaneVisible: true
} as const satisfies PreferencesShape;
