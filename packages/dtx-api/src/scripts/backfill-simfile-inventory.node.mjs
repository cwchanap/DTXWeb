// Node operator entry point for the inventory backfill. Bun is not used here:
// the plan requires the installed Node runtime (>=22.15; 22.15-22.17 need
// --experimental-strip-types, >=22.18 strips by default). This hook resolves
// the repo's extensionless TypeScript imports before the CLI is loaded.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
	resolve(specifier, context, nextResolve) {
		try {
			return nextResolve(specifier, context);
		} catch (error) {
			if (!specifier.startsWith('.') || !context.parentURL) throw error;
			const base = new URL(specifier, context.parentURL);
			for (const suffix of ['.ts', '.tsx', '/index.ts']) {
				const candidate = new URL(base.href + suffix);
				if (existsSync(fileURLToPath(candidate))) {
					return { url: candidate.href, shortCircuit: true };
				}
			}
			throw error;
		}
	}
});

const { main } = await import('./backfill-simfile-inventory.ts');
await main(process.argv.slice(2));
