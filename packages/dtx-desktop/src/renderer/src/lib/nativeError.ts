/** The text of a failed native command, or '' when there is none. Tauri rejects with a string. */
export const nativeErrorText = (cause: unknown): string => {
	if (typeof cause === 'string') return cause;
	return cause instanceof Error ? cause.message : '';
};
