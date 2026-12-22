// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createDriveProtocolFixture, md5Hex } from './driveProtocolFixture';

const DRIVE = 'https://www.googleapis.com';

describe('Drive protocol fixture standalone handle()', () => {
	it('serves a children listing and a resumable create through the same routes', async () => {
		const fixture = createDriveProtocolFixture();
		const auth = { Authorization: `Bearer ${fixture.accessToken}` };
		fixture.addFolder({ id: 'folder-1', name: 'Song' });
		fixture.addFile({
			id: 'file-1',
			name: 'song.dtx',
			parents: ['folder-1'],
			bytes: new TextEncoder().encode('abc')
		});

		const query = encodeURIComponent("'folder-1' in parents and trashed = false");
		const listing = await fixture.handle(
			new Request(`${DRIVE}/drive/v3/files?q=${query}`, { headers: auth })
		);
		expect(listing.status).toBe(200);
		expect(await listing.json()).toMatchObject({
			files: [{ id: 'file-1', name: 'song.dtx', size: '3' }]
		});

		const archive = new TextEncoder().encode('zip bytes');
		const start = await fixture.handle(
			new Request(`${DRIVE}/upload/drive/v3/files?uploadType=resumable`, {
				method: 'POST',
				headers: {
					...auth,
					'Content-Type': 'application/json',
					'X-Upload-Content-Type': 'application/zip',
					'X-Upload-Content-Length': String(archive.byteLength)
				},
				body: JSON.stringify({
					id: 'archive-1',
					name: 'song.zip',
					parents: ['folder-1'],
					mimeType: 'application/zip'
				})
			})
		);
		expect(start.status).toBe(200);
		const session = start.headers.get('Location');
		expect(session).toMatch(/\/upload\/session\/[^/]+$/);

		const sent = await fixture.handle(
			new Request(session!, {
				method: 'PUT',
				headers: {
					'Content-Range': `bytes 0-${archive.byteLength - 1}/${archive.byteLength}`
				},
				body: archive
			})
		);
		expect(sent.status).toBe(200);
		expect(await sent.json()).toMatchObject({
			id: 'archive-1',
			md5Checksum: md5Hex(archive),
			size: String(archive.byteLength)
		});
		expect(fixture.entries.get('archive-1')).toMatchObject({
			name: 'song.zip',
			parents: ['folder-1'],
			trashed: false
		});
	});
});
