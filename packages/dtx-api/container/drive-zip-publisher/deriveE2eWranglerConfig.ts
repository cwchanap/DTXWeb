/**
 * Derives a temporary Wrangler config for the Docker-backed E2E: containers enabled and the
 * Drive fixture origin set. The committed wrangler.jsonc keeps containers disabled in local
 * development, and no committed environment sets the origin.
 *
 *   bun deriveE2eWranglerConfig.ts --drive-origin http://host.docker.internal:18081
 *
 * Prints the path of the derived file. Relative paths are made absolute, so the file can sit
 * in the temporary directory instead of the repository.
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Wrangler var that points the container at the Drive fixture. Local and E2E configuration only. */
export const DRIVE_ORIGIN_VAR = 'DRIVE_ZIP_PUBLISHER_DRIVE_ORIGIN';

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const absolutePath = (apiRoot: string, value: unknown): unknown =>
	typeof value === 'string' && !isAbsolute(value) ? resolve(apiRoot, value) : value;

export const normalizeDriveOrigin = (value: string): string => {
	const url = new URL(value);
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error('The Drive fixture origin must use http or https');
	}
	return url.origin;
};

export const deriveE2eWranglerConfig = (
	source: JsonObject,
	{ apiRoot, driveOrigin }: { apiRoot: string; driveOrigin: string }
): JsonObject => {
	const derived = structuredClone(source);

	if (derived.$schema !== undefined) {
		derived.$schema = absolutePath(apiRoot, derived.$schema);
	}
	if (derived.main !== undefined) {
		derived.main = absolutePath(apiRoot, derived.main);
	}
	for (const container of Array.isArray(derived.containers) ? derived.containers : []) {
		if (isObject(container)) {
			container.image = absolutePath(apiRoot, container.image);
		}
	}
	for (const database of Array.isArray(derived.d1_databases) ? derived.d1_databases : []) {
		if (isObject(database)) {
			database.migrations_dir = absolutePath(apiRoot, database.migrations_dir);
		}
	}

	derived.dev = { ...(isObject(derived.dev) ? derived.dev : {}), enable_containers: true };
	derived.vars = {
		...(isObject(derived.vars) ? derived.vars : {}),
		[DRIVE_ORIGIN_VAR]: normalizeDriveOrigin(driveOrigin)
	};
	return derived;
};

const readArgument = (name: string): string | undefined => {
	const index = process.argv.indexOf(name);
	return index === -1 ? undefined : process.argv[index + 1];
};

const main = async (): Promise<void> => {
	const driveOrigin = readArgument('--drive-origin');
	if (!driveOrigin) {
		console.error('Usage: bun deriveE2eWranglerConfig.ts --drive-origin <http(s) origin>');
		process.exit(2);
	}

	const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
	const source = JSON.parse(
		await readFile(join(apiRoot, 'wrangler.jsonc'), 'utf8')
	) as JsonObject;
	const derived = deriveE2eWranglerConfig(source, { apiRoot, driveOrigin });

	const directory = await mkdtemp(join(tmpdir(), 'drive-zip-e2e-'));
	const path = join(directory, 'wrangler.jsonc');
	await writeFile(path, `${JSON.stringify(derived, null, '\t')}\n`);
	console.log(path);
};

if (import.meta.main) {
	await main();
}
