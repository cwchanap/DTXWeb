import type { SimfileModel } from '@dtx/common';

/**
 * Concise catalog-record identifier for explicit link confirmations:
 * the catalog (simfile) id ALWAYS, plus display id / title / artist when
 * the record is already loaded locally. Callers pass the loaded catalog
 * models keyed by String(id); absent metadata falls back to the bare id
 * so confirmation is never blocked on it — and no new fetch is made.
 */
export const catalogRecordLabel = (
	modelsById: Map<string, SimfileModel>,
	simfileId: string | null | undefined
): string => {
	if (!simfileId) return '';
	const model = modelsById.get(String(simfileId));
	if (!model) return `catalog ${simfileId}`;
	const meta = [
		model.displayId !== null && model.displayId !== undefined ? `#${model.displayId}` : '',
		[String(model.title ?? '').trim(), String(model.artist ?? '').trim()]
			.filter(Boolean)
			.join(' — ')
	]
		.filter(Boolean)
		.join(' ');
	return meta ? `catalog ${simfileId} — ${meta}` : `catalog ${simfileId}`;
};

/**
 * Catalog models keyed by String(id) for confirmation labels, extended
 * with already-cached v2 linkage entries' cloudSongData as a fallback for
 * catalog ids the loaded list does not cover (e.g. a record linked on
 * another device and only known through the linkage cache). Cache entries
 * are untrusted localStorage data: only entries whose cloudSongData is an
 * object with a finite numeric id contribute, and the fields
 * catalogRecordLabel reads are sanitized to their SimfileModel shapes.
 * No fetch is made — this only reads data already available locally.
 */
export const catalogModelsWithLinkageCache = (
	loadedModels: readonly SimfileModel[],
	linkageCache: Record<string, { cloudSongData?: unknown } | null | undefined>
): Map<string, SimfileModel> => {
	const map = new Map<string, SimfileModel>();
	for (const file of loadedModels) {
		map.set(String(file.id), file);
	}
	for (const entry of Object.values(linkageCache)) {
		const data = entry?.cloudSongData;
		if (typeof data !== 'object' || data === null) continue;
		const candidate = data as Record<string, unknown>;
		const id = candidate.id;
		if (typeof id !== 'number' || !Number.isFinite(id)) continue;
		const key = String(id);
		if (map.has(key)) continue;
		map.set(key, {
			...candidate,
			id,
			displayId: typeof candidate.displayId === 'number' ? candidate.displayId : null,
			title: typeof candidate.title === 'string' ? candidate.title : '',
			artist: typeof candidate.artist === 'string' ? candidate.artist : ''
		} as SimfileModel);
	}
	return map;
};
