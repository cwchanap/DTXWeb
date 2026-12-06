// Populates simfile_objects from the actual local R2 objects that
// prepare-stack.ts just uploaded. getPlatformProxy reuses the same
// `wrangler --persist-to` state, so size/uploaded are the real R2 metadata
// rather than invented values.
//
// Usage: node setup/seed-inventory.mjs <dtx-api-dir> <persist-v3-dir> <id...>
import { getPlatformProxy } from 'wrangler';
import { join } from 'node:path';

const [pkgDir, persistPath, ...rawIds] = process.argv.slice(2);
const simfileIds = rawIds.map(Number);
if (!pkgDir || !persistPath || simfileIds.some((id) => !Number.isSafeInteger(id))) {
	console.error('[seed-inventory] usage: node seed-inventory.mjs <pkgDir> <persistPath> <id...>');
	process.exit(1);
}

const proxy = await getPlatformProxy({
	configPath: join(pkgDir, 'wrangler.jsonc'),
	persist: { path: persistPath },
	remoteBindings: false
});

try {
	const { DB, DTXFILE_BUCKET } = proxy.env;
	const statements = [];
	for (const simfileId of simfileIds) {
		const prefix = `${simfileId}/`;
		statements.push(
			DB.prepare('DELETE FROM simfile_objects WHERE simfile_id = ?').bind(simfileId)
		);

		let cursor;
		do {
			const page = await DTXFILE_BUCKET.list({
				prefix,
				limit: 1000,
				...(cursor ? { cursor } : {})
			});
			for (const object of page.objects ?? []) {
				if (object.key.length <= prefix.length) continue;
				statements.push(
					DB.prepare(
						'INSERT INTO simfile_objects (key, simfile_id, size, uploaded) VALUES (?, ?, ?, ?)'
					).bind(object.key, simfileId, object.size, object.uploaded.toISOString())
				);
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}

	if (statements.length > 0) await DB.batch(statements);
	console.log(
		`[seed-inventory] recorded ${statements.length - simfileIds.length} R2 objects for ${simfileIds.join('/')}`
	);
} finally {
	await proxy.dispose();
}
