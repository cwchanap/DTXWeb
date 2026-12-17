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
