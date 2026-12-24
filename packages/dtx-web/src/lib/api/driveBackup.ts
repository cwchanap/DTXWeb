import type { ClientError } from 'graphql-request';
import {
	CreateDrivePickerTokenDocument,
	DriveBackupStatusDocument,
	PublishArchiveSimfileDocument,
	SetDriveBackupRootDocument,
	SetDrivePublishFolderDocument,
	type DriveBackupStatusQuery,
	type PublishArchiveSimfileQuery,
	type SetDriveBackupRootMutation,
	type SetDrivePublishFolderMutation
} from './generated/graphql';
import { getClient, type ClientCtx } from './client';

export type DriveBackupStatusInfo = DriveBackupStatusQuery['driveBackupStatus'];
export type PublishArchiveSimfile = NonNullable<PublishArchiveSimfileQuery['simfile']> & {
	/** Set only when the song's last publication stopped with ARCHIVE_NOT_AUTHORIZED. */
	archiveFileId: string | null;
};

export { DriveBackupStatusValue, DrivePublishStatus } from './generated/graphql';

/**
 * Live-validated Drive backup grant/root status from the owner-only
 * GraphQL operation. Grant readiness is never inferred from callback
 * parameters or linked-account rows — the server re-validates the owned
 * Google row and a live read-only Drive request.
 */
export const getDriveBackupStatus = async (
	accountId?: string,
	ctx?: ClientCtx
): Promise<DriveBackupStatusInfo> => {
	const client = await getClient(ctx);
	const result = await client.request(DriveBackupStatusDocument, {
		accountId: accountId ?? null
	});
	return result.driveBackupStatus;
};

/**
 * Validates the chosen folder live on the server (folder MIME, not
 * trashed, readable) and only then atomically saves it as the backup
 * root for the selected owned account.
 */
export const setDriveBackupRoot = async (
	accountId: string,
	folderIdOrUrl: string,
	ctx?: ClientCtx
): Promise<SetDriveBackupRootMutation['setDriveBackupRoot']> => {
	const client = await getClient(ctx);
	const result = await client.request(SetDriveBackupRootDocument, { accountId, folderIdOrUrl });
	return result.setDriveBackupRoot;
};

/**
 * Short-lived access token for one Google Picker session on an owned account
 * with both Drive scopes. Cookie sessions only. Hand it to Picker and drop
 * it: never store or log it.
 */
export const createDrivePickerToken = async (
	accountId: string,
	ctx?: ClientCtx
): Promise<string> => {
	const client = await getClient(ctx);
	const result = await client.request(CreateDrivePickerTokenDocument, { accountId });
	return result.createDrivePickerToken;
};

/**
 * Saves the public folder that published ZIPs are uploaded into, after the
 * server has checked it live.
 */
export const setDrivePublishFolder = async (
	accountId: string,
	folderId: string,
	ctx?: ClientCtx
): Promise<SetDrivePublishFolderMutation['setDrivePublishFolder']> => {
	const client = await getClient(ctx);
	const result = await client.request(SetDrivePublishFolderDocument, { accountId, folderId });
	return result.setDrivePublishFolder;
};

/**
 * The owned song's title and the ZIP that needs this app's authorization, for the
 * exact-file Picker. The server returns both only to the owner, and the file ID
 * comes from this record, never from a URL.
 */
export const getPublishArchiveSimfile = async (
	simfileId: string,
	ctx?: ClientCtx
): Promise<PublishArchiveSimfile | null> => {
	const client = await getClient(ctx);
	let result: PublishArchiveSimfileQuery;
	try {
		result = await client.request(PublishArchiveSimfileDocument, { id: simfileId });
	} catch (caughtError) {
		// FORBIDDEN: the signed-in account does not own the song, so it is not in this account.
		const forbidden = (caughtError as ClientError).response?.errors?.some(
			(e) => e.extensions?.code === 'FORBIDDEN'
		);
		// Any other failure is a real load error. Rethrow it so the page keeps its retry.
		if (forbidden) return null;
		throw caughtError;
	}
	if (!result.simfile) return null;
	return {
		...result.simfile,
		archiveFileId: result.simfilePublication?.archiveFileId ?? null
	};
};
