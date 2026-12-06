/** Escapes SQLite LIKE metacharacters so user input matches literally (ESCAPE '\'). */
export const escapeLikePattern = (value: string): string =>
	value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
