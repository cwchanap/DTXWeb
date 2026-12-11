import {
	DriveBackupStatusDocument,
	SetDriveBackupRootDocument,
	type DriveBackupStatusQuery,
	type SetDriveBackupRootMutation
} from './generated/graphql';
import { getClient, type ClientCtx } from './client';

export type DriveBackupStatusInfo = DriveBackupStatusQuery['driveBackupStatus'];

export { DriveBackupStatusValue } from './generated/graphql';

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
