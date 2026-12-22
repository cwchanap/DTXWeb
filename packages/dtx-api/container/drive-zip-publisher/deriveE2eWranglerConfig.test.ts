import { describe, expect, it } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
	DRIVE_ORIGIN_VAR,
	deriveE2eWranglerConfig,
	normalizeDriveOrigin
} from './deriveE2eWranglerConfig';

const apiRoot = resolve(import.meta.dir, '../..');

type ContainerEntry = {
	class_name: string;
	image?: string;
	instance_type?: string;
	max_instances?: number;
};

type Environment = {
	vars?: Record<string, string>;
	containers: ContainerEntry[];
	durable_objects: { bindings: unknown[] };
	migrations: unknown[];
};

type WranglerConfig = Environment & {
	main: string;
	dev: { enable_containers: boolean };
	d1_databases: { migrations_dir: string }[];
	env: Record<string, Environment>;
};

const readCommittedConfig = async (): Promise<WranglerConfig> =>
	JSON.parse(await readFile(join(apiRoot, 'wrangler.jsonc'), 'utf8')) as WranglerConfig;

const publisherEntry = (environment: Environment): ContainerEntry => {
	const entry = environment.containers.find(
		(container) => container.class_name === 'DriveZipPublisherContainer'
	);
	if (!entry) {
		throw new Error('the publisher container is not configured');
	}
	return entry;
};

describe('committed Wrangler configuration', () => {
	it('keeps containers disabled in the default local configuration', async () => {
		const config = await readCommittedConfig();

		expect(config.dev.enable_containers).toBe(false);
	});

	it('never sets the Drive origin override in any committed environment', async () => {
		const config = await readCommittedConfig();
		const environments = [config, ...Object.values(config.env)];

		for (const environment of environments) {
			expect(environment.vars?.[DRIVE_ORIGIN_VAR]).toBeUndefined();
		}
	});

	it('gives the publisher container its own migration tag and two instances at most', async () => {
		const config = await readCommittedConfig();
		const environments = [config, config.env.production, config.env['pre-prod']];

		for (const environment of environments) {
			expect(publisherEntry(environment)).toMatchObject({
				instance_type: 'basic',
				max_instances: 2
			});
			expect(environment.durable_objects.bindings).toContainEqual({
				name: 'DRIVE_ZIP_PUBLISHER',
				class_name: 'DriveZipPublisherContainer'
			});
			expect(environment.migrations).toContainEqual({
				tag: 'drive-zip-publisher-v1',
				new_sqlite_classes: ['DriveZipPublisherContainer']
			});
		}
	});
});

describe('deriveE2eWranglerConfig', () => {
	it('enables containers and sets the fixture origin without touching the source', async () => {
		const source = await readCommittedConfig();
		const snapshot = structuredClone(source);

		const derived = deriveE2eWranglerConfig(source as unknown as Record<string, unknown>, {
			apiRoot,
			driveOrigin: 'http://host.docker.internal:18081/'
		}) as unknown as WranglerConfig;

		expect(derived.dev.enable_containers).toBe(true);
		expect(derived.vars?.[DRIVE_ORIGIN_VAR]).toBe('http://host.docker.internal:18081');
		expect(source).toEqual(snapshot);
	});

	it('makes the entry point, container image and migrations absolute', async () => {
		const derived = deriveE2eWranglerConfig(
			(await readCommittedConfig()) as unknown as Record<string, unknown>,
			{ apiRoot, driveOrigin: 'http://127.0.0.1:18081' }
		) as unknown as WranglerConfig;

		expect(derived.main).toBe(join(apiRoot, 'src/index.ts'));
		expect(derived.d1_databases[0]?.migrations_dir).toBe(join(apiRoot, 'd1-migrations'));
		const image = publisherEntry(derived).image ?? '';
		expect(image).toBe(join(apiRoot, 'container/drive-zip-publisher/Dockerfile'));
		expect(await Bun.file(image).exists()).toBe(true);
	});

	it('refuses an origin that is not http or https', () => {
		expect(() => normalizeDriveOrigin('file:///etc/passwd')).toThrow('http or https');
		expect(() => normalizeDriveOrigin('not a url')).toThrow();
	});
});
