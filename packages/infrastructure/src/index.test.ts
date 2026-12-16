import * as pulumi from '@pulumi/pulumi';
import type { MockResourceArgs } from '@pulumi/pulumi/runtime';
import { describe, expect, it, vi } from 'vitest';

const resolveOutput = <T>(output: pulumi.Output<T>): Promise<T> =>
	new Promise((resolve) => {
		output.apply((value) => {
			resolve(value);
			return value;
		});
	});

const baseConfig = {
	'dtxweb-infrastructure:cloudflareAccountId': 'account-id',
	'dtxweb-infrastructure:cloudflareZoneId': 'zone-id',
	'dtxweb-infrastructure:accessEmail': 'operator@example.com'
};

const registerStack = async (
	stack: 'pre-prod' | 'production',
	config: Record<string, string>
): Promise<MockResourceArgs[]> => {
	const resources: MockResourceArgs[] = [];

	await pulumi.runtime.setMocks(
		{
			call: () => ({}),
			newResource: (args) => {
				resources.push(args);
				return { id: `${args.name}-id`, state: args.inputs };
			}
		},
		'dtxweb-infrastructure',
		stack
	);
	pulumi.runtime.setAllConfig(config, ['dtxweb-infrastructure:accessEmail']);

	vi.resetModules();
	const index = await import('./index.js');
	await Promise.all(Object.values(index).map((output) => resolveOutput(output as any)));

	return resources;
};

describe('stack registration', () => {
	it('registers the exact expanded production stack', async () => {
		const resources = await registerStack('production', baseConfig);
		const cloudflareResources = resources.filter((resource) =>
			resource.type.startsWith('cloudflare:')
		);
		const typeOf = (typeName: string) =>
			cloudflareResources.filter((resource) => resource.type === typeName);

		expect(cloudflareResources).toHaveLength(7);
		expect(
			typeOf('cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication')
		).toHaveLength(1);
		const postureRules = typeOf(
			'cloudflare:index/zeroTrustDevicePostureRule:ZeroTrustDevicePostureRule'
		);
		expect(postureRules).toHaveLength(1);
		expect(postureRules[0]?.inputs).toMatchObject({
			name: 'DTXWeb Production App Gateway Check',
			type: 'gateway'
		});
		expect(typeOf('cloudflare:index/d1Database:D1Database')).toHaveLength(1);
		expect(typeOf('cloudflare:index/r2Bucket:R2Bucket')).toHaveLength(1);
		expect(typeOf('cloudflare:index/workersKvNamespace:WorkersKvNamespace')).toHaveLength(1);
		expect(typeOf('cloudflare:index/workersCustomDomain:WorkersCustomDomain')).toHaveLength(2);

		const forbiddenTypes = [
			'worker:Worker',
			'r2BucketCors',
			'r2ManagedDomain',
			'r2CustomDomain'
		];
		expect(
			cloudflareResources.filter((resource) =>
				forbiddenTypes.some((forbidden) => resource.type.includes(forbidden))
			)
		).toEqual([]);
	}, 15000);

	it('wires the pre-prod VM service token config into the Access application', async () => {
		const resources = await registerStack('pre-prod', {
			...baseConfig,
			'dtxweb-infrastructure:vmServiceTokenId': 'vm-token-id'
		});
		const accessApplications = resources.filter(
			(resource) =>
				resource.type ===
				'cloudflare:index/zeroTrustAccessApplication:ZeroTrustAccessApplication'
		);

		expect(accessApplications).toHaveLength(1);
		const inputs = accessApplications[0]?.inputs;
		expect(inputs).toMatchObject({ allowAuthenticateViaWarp: true });
		expect(inputs?.policies?.value).toMatchObject([
			expect.anything(),
			{
				name: 'DTXWeb VM service-token device',
				decision: 'non_identity',
				precedence: 2,
				includes: [{ serviceToken: { tokenId: 'vm-token-id' } }]
			}
		]);
	}, 15000);
});
