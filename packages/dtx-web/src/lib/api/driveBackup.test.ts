import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockEnv, requestMock } = vi.hoisted(() => {
	const mockEnv = { PUBLIC_DTX_API_URL: 'https://api.test' };
	const requestMock = vi.fn();
	return { mockEnv, requestMock };
});

vi.mock('$env/dynamic/public', () => ({ env: mockEnv }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('./transport', () => ({
	makeBrowserClient: () => ({ request: requestMock, url: 'x', requestConfig: { headers: {} } }),
	makeServiceBindingClient: () => ({ request: requestMock })
}));

import { getPublishArchiveSimfile } from './driveBackup';

/** A GraphQL failure shaped like graphql-request's ClientError. */
const graphQlError = (code: string) =>
	Object.assign(new Error('GraphQL request failed'), {
		response: { errors: [{ message: code, extensions: { code } }] }
	});

beforeEach(() => {
	requestMock.mockReset();
});

describe('getPublishArchiveSimfile', () => {
	it('returns the song with the ZIP file ID from its publication', async () => {
		requestMock.mockResolvedValue({
			simfile: { id: '7', title: 'Song Seven' },
			simfilePublication: { archiveFileId: 'zip-7' }
		});

		expect(await getPublishArchiveSimfile('7')).toEqual({
			id: '7',
			title: 'Song Seven',
			archiveFileId: 'zip-7'
		});
	});

	it('reports no ZIP file ID when the song has no publication', async () => {
		requestMock.mockResolvedValue({
			simfile: { id: '7', title: 'Song Seven' },
			simfilePublication: null
		});

		expect(await getPublishArchiveSimfile('7')).toEqual({
			id: '7',
			title: 'Song Seven',
			archiveFileId: null
		});
	});

	it('returns null when the song is not in the account', async () => {
		requestMock.mockResolvedValue({ simfile: null, simfilePublication: null });

		expect(await getPublishArchiveSimfile('7')).toBeNull();
	});

	it('returns null when the signed-in account does not own the song', async () => {
		requestMock.mockRejectedValue(graphQlError('FORBIDDEN'));

		expect(await getPublishArchiveSimfile('7')).toBeNull();
	});

	it('rethrows other failures so the page keeps its retry', async () => {
		const graphQlFailure = graphQlError('INTERNAL_SERVER_ERROR');
		const networkFailure = new TypeError('Failed to fetch');
		requestMock.mockRejectedValueOnce(graphQlFailure).mockRejectedValueOnce(networkFailure);

		await expect(getPublishArchiveSimfile('7')).rejects.toBe(graphQlFailure);
		await expect(getPublishArchiveSimfile('7')).rejects.toBe(networkFailure);
	});
});
