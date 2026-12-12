// Date-only values describe a calendar day. Parsing them as UTC can move
// publication to the previous day for users west of Greenwich.
export function formatPublishDate(value?: string | null): string {
	if (!value) return '—';
	const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
		? new Date(value + 'T00:00:00')
		: new Date(value);
	return date.toLocaleDateString();
}
