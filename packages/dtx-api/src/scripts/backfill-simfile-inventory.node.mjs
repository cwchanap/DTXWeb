// Node operator entry point for the inventory backfill. Bun is not used here:
// the plan requires the installed Node runtime with TypeScript type stripping
// enabled by default (>=22.18, or >=23.6 on the 23.x line). This hook resolves
// the repo's extensionless TypeScript imports before the CLI is loaded.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
const typescriptByDefault =
	major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
if (!typescriptByDefault) {
	console.error(
		`backfill:inventory requires Node >=22.18 or >=23.6 (TypeScript type stripping ` +
			`is enabled by default); running ${process.versions.node}. The package script ` +
			`cannot forward --experimental-strip-types.`
	);
	process.exit(1);
}

// Imported after the guard: registerHooks does not exist on older runtimes.
const { registerHooks } = await import('node:module');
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
