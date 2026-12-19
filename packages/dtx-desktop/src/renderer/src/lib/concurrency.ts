/**
 * `items.map(fn)` + `Promise.all` with a bounded number of in-flight
 * calls. Results preserve input order. Used for validation fanouts where
 * firing one request per catalog row would stampede the API/IPC layer
 * (and contend on token refresh near expiry).
 */
export const mapWithConcurrency = async <T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
	const results = new Array<R>(items.length);
	let next = 0;
	const workerCount = Math.min(
		Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 1),
		items.length
	);
	const workers = Array.from({ length: workerCount }, async () => {
		while (next < items.length) {
			const index = next;
			next += 1;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
};
