import { hashPassword } from 'better-auth/crypto';
import { TEST_USER_EMAIL, TEST_USER_ID, TEST_USER_PASSWORD } from '../test-config';

/** Fixed account id matching the local Better Auth convention. */
const TEST_ACCOUNT_ID = `account-credential-${TEST_USER_ID}`;

/** 2025-01-01T00:00:00.000Z, the timestamp the local auth seed has always used. */
const SEED_TIMESTAMP = 1735689600000;

const sqlString = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/**
 * Build the current Better Auth `user` and credential `account` rows that the
 * local web stack uses for login. The SQL is executed by prepare-stack against
 * its already-migrated local D1; this module never opens a database connection.
 */
export const createBetterAuthSeedSql = async (): Promise<string> => {
	const password = sqlString(await hashPassword(TEST_USER_PASSWORD));
	const userId = sqlString(TEST_USER_ID);
	const timestamp = String(SEED_TIMESTAMP);

	return [
		'-- Local E2E Better Auth identity; only user and credential account rows are emitted.',
		`INSERT INTO "user" ("id", "name", "email", "email_verified", "image", "created_at", "updated_at") VALUES (${userId}, 'E2E Test User', ${sqlString(TEST_USER_EMAIL.toLowerCase())}, 1, NULL, ${timestamp}, ${timestamp});`,
		`INSERT INTO "account" ("id", "account_id", "provider_id", "user_id", "password", "created_at", "updated_at") VALUES (${sqlString(TEST_ACCOUNT_ID)}, ${userId}, 'credential', ${userId}, ${password}, ${timestamp}, ${timestamp});`
	].join('\n');
};
