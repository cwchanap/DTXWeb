/**
 * The part of bun:sqlite that the Drive ZIP E2E runner uses. The runner runs under Bun (the repo
 * pins bun 1.3.9), and the Workers type set does not include Bun's own types. This file has no
 * imports or exports, so it stays an ambient declaration.
 */
declare module 'bun:sqlite' {
	export interface DatabaseOptions {
		readonly?: boolean;
	}

	export interface Statement<Row = unknown> {
		all(...params: unknown[]): Row[];
		get(...params: unknown[]): Row | null;
	}

	export class Database {
		constructor(filename: string, options?: DatabaseOptions);
		prepare<Row = unknown>(sql: string): Statement<Row>;
		close(): void;
	}
}
