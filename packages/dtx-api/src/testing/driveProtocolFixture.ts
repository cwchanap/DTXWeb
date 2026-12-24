/**
 * In-memory stand-in for the Google Drive v3 endpoints that the publication job and
 * the packaging container call (HPA-1046). It answers with the same HTTP shapes as
 * Google's API: file metadata, children listing, permissions, ID generation, resumable
 * create and update, chunk upload with status query, and the OAuth token endpoint
 * (for revoked grants).
 *
 * `fetch` has the job's `DriveFetch` shape. `handle` takes a standard Request, so the
 * same fixture can run behind Bun.serve for end-to-end tests. Faults are injected per
 * request: a status with an optional reason, a dropped connection before Drive applies
 * the request, or a lost response after it does. A dropped socket can only be
 * approximated over HTTP, so `handle` answers 503 for both, and applies a lost response first.
 *
 * Test-only. It is never part of a build output.
 */
import { createHash, randomUUID } from 'node:crypto';

export const DRIVE_FIXTURE_FOLDER_MIME = 'application/vnd.google-apps.folder';

const GOOGLE_ERROR_MARKER = 'GOOGLE-RESPONSE-BODY-MUST-NOT-LEAK';

export type DriveFixturePermission = { type: string; role: string; view?: string };

export type DriveFixtureFault =
	/** Google answers with this status and reason. Nothing changes. */
	| { status: number; reason?: string }
	/** The connection fails before Drive sees the request. Nothing changes. */
	| 'drop'
	/** Drive applies the request, then the response is lost. */
	| 'lose-response';

export type DriveFixtureRule = {
	method: string;
	/** Matched against the URL pathname. */
	path: RegExp;
	fault: DriveFixtureFault;
	/** How many matching requests the rule takes. Default 1. */
	times?: number;
};

export type DriveFixtureRequest = {
	method: string;
	pathname: string;
	search: string;
	host: string;
};

export type DriveFixtureEntry = {
	id: string;
	name: string;
	mimeType: string;
	parents: string[];
	trashed: boolean;
	/** Whether this app's OAuth client was granted access to the item (drive.file). */
	appAuthorized: boolean;
	canAddChildren: boolean;
	/** Permissions set on the item itself. Ancestors' permissions are inherited. */
	permissions: DriveFixturePermission[];
	/** Bytes of a file. Null for a folder. */
	bytes: Uint8Array | null;
	version: string;
};

export type DriveFixtureFolderInput = {
	id: string;
	name: string;
	parents?: string[];
	appAuthorized?: boolean;
	canAddChildren?: boolean;
	/** Adds an `anyone` reader permission to the folder. */
	publicReader?: boolean;
};

export type DriveFixtureFileInput = {
	id: string;
	name: string;
	parents?: string[];
	bytes: Uint8Array;
	mimeType?: string;
	appAuthorized?: boolean;
};

type Session = {
	kind: 'create' | 'update';
	fileId: string;
	name: string;
	mimeType: string;
	parents: string[];
	total: number;
	buffer: Uint8Array;
	received: number;
	completed: boolean;
};

export const md5Hex = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');

const newId = (): string => `fixture${randomUUID().replaceAll('-', '').slice(0, 24)}`;

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers }
	});

/** Google-shaped error body. Tests check that it never reaches a container or job response. */
const errorResponse = (status: number, reason?: string): Response =>
	jsonResponse(
		{
			error: {
				code: status,
				message: GOOGLE_ERROR_MARKER,
				errors: reason ? [{ reason, message: GOOGLE_ERROR_MARKER }] : []
			}
		},
		status
	);

const CHILD_QUERY = /^'(.*)' in parents and trashed = false$/;

const unescapeQueryLiteral = (value: string): string =>
	value.replace(/\\'/g, "'").replace(/\\\\/g, '\\');

export const createDriveProtocolFixture = (options: { accessToken?: string } = {}) => {
	const accessToken = options.accessToken ?? 'fixture-access-token';
	const entries = new Map<string, DriveFixtureEntry>();
	const sessions = new Map<string, Session>();
	const rules: DriveFixtureRule[] = [];
	const requests: DriveFixtureRequest[] = [];
	let revoked = false;
	let versionCounter = 0;

	const nextVersion = (): string => {
		versionCounter += 1;
		return String(versionCounter);
	};

	const isFolder = (entry: DriveFixtureEntry): boolean =>
		entry.mimeType === DRIVE_FIXTURE_FOLDER_MIME;

	const effectivePermissions = (entry: DriveFixtureEntry): DriveFixturePermission[] => {
		const inherited = entry.parents.flatMap((parentId) => {
			const parent = entries.get(parentId);
			return parent ? effectivePermissions(parent) : [];
		});
		return [...entry.permissions, ...inherited];
	};

	const resource = (entry: DriveFixtureEntry) => ({
		id: entry.id,
		name: entry.name,
		mimeType: entry.mimeType,
		trashed: entry.trashed,
		parents: entry.parents,
		isAppAuthorized: entry.appAuthorized,
		capabilities: { canAddChildren: entry.canAddChildren },
		md5Checksum: entry.bytes ? md5Hex(entry.bytes) : undefined,
		size: entry.bytes ? String(entry.bytes.byteLength) : undefined,
		version: entry.version
	});

	const takeRule = (method: string, pathname: string): DriveFixtureRule | undefined => {
		const index = rules.findIndex(
			(rule) => rule.method === method && rule.path.test(pathname) && (rule.times ?? 1) > 0
		);
		if (index < 0) return undefined;
		const rule = rules[index];
		rules[index] = { ...rule, times: (rule.times ?? 1) - 1 };
		return rules[index];
	};

	/** Parents that a create may use: present, folders, writable by this app. */
	const writableParentsError = (parents: string[]): Response | null => {
		for (const parentId of parents) {
			const parent = entries.get(parentId);
			if (!parent) return errorResponse(404);
			if (!isFolder(parent) || !parent.canAddChildren || !parent.appAuthorized) {
				return errorResponse(403, 'insufficientFilePermissions');
			}
		}
		return null;
	};

	const openSession = (
		origin: string,
		session: Omit<Session, 'total' | 'buffer' | 'received' | 'completed'>,
		total: number
	): Response => {
		const sessionId = newId();
		sessions.set(sessionId, {
			...session,
			total,
			buffer: new Uint8Array(total),
			received: 0,
			completed: false
		});
		return new Response(null, {
			status: 200,
			headers: { Location: `${origin}/upload/session/${sessionId}` }
		});
	};

	const resumeResponse = (session: Session): Response =>
		new Response(null, {
			status: 308,
			headers: session.received > 0 ? { Range: `bytes=0-${session.received - 1}` } : {}
		});

	const commit = (session: Session): DriveFixtureEntry => {
		if (session.kind === 'create') {
			const created: DriveFixtureEntry = {
				id: session.fileId,
				name: session.name,
				mimeType: session.mimeType,
				parents: session.parents,
				trashed: false,
				appAuthorized: true,
				canAddChildren: false,
				permissions: [],
				bytes: session.buffer,
				version: nextVersion()
			};
			entries.set(created.id, created);
			return created;
		}
		const updated = entries.get(session.fileId)!;
		updated.bytes = session.buffer;
		updated.version = nextVersion();
		return updated;
	};

	const handleSession = async (request: Request, sessionId: string): Promise<Response> => {
		const session = sessions.get(sessionId);
		if (!session) return errorResponse(404);
		const range = request.headers.get('content-range') ?? '';
		if (/^bytes \*\/\d+$/.test(range)) {
			return session.completed
				? jsonResponse(resource(entries.get(session.fileId)!), 200)
				: resumeResponse(session);
		}
		const chunk = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
		if (!chunk) return errorResponse(400);
		const start = Number(chunk[1]);
		const end = Number(chunk[2]);
		const bytes = new Uint8Array(await request.arrayBuffer());
		if (start !== session.received || bytes.byteLength !== end - start + 1) {
			return resumeResponse(session);
		}
		session.buffer.set(bytes, start);
		session.received = end + 1;
		if (session.received < session.total) return resumeResponse(session);
		session.completed = true;
		return jsonResponse(resource(commit(session)), 200);
	};

	const handleSessionStart = async (
		request: Request,
		url: URL,
		kind: 'create' | 'update',
		fileId?: string
	): Promise<Response> => {
		const total = Number(request.headers.get('x-upload-content-length'));
		if (kind === 'create') {
			const body = (await request.json()) as {
				id?: string;
				name?: string;
				parents?: string[];
				mimeType?: string;
			};
			const id = body.id ?? newId();
			if (entries.has(id)) return errorResponse(409);
			const parents = body.parents ?? [];
			const rejected = writableParentsError(parents);
			if (rejected) return rejected;
			return openSession(
				url.origin,
				{
					kind,
					fileId: id,
					name: body.name ?? '',
					mimeType: body.mimeType ?? 'application/octet-stream',
					parents
				},
				total
			);
		}
		const existing = entries.get(fileId!);
		if (!existing || isFolder(existing)) return errorResponse(404);
		if (!existing.appAuthorized) return errorResponse(403, 'insufficientFilePermissions');
		return openSession(
			url.origin,
			{
				kind,
				fileId: existing.id,
				name: existing.name,
				mimeType: existing.mimeType,
				parents: existing.parents
			},
			total
		);
	};

	const listChildren = (url: URL): Response => {
		const match = CHILD_QUERY.exec(url.searchParams.get('q') ?? '');
		if (!match) return errorResponse(400);
		const parentId = unescapeQueryLiteral(match[1]);
		const files = [...entries.values()]
			.filter((entry) => entry.parents.includes(parentId) && !entry.trashed)
			.map((entry) => ({
				id: entry.id,
				name: entry.name,
				mimeType: entry.mimeType,
				size: entry.bytes ? String(entry.bytes.byteLength) : undefined,
				md5Checksum: entry.bytes ? md5Hex(entry.bytes) : undefined,
				version: entry.version,
				modifiedTime: '2026-12-01T00:00:00.000Z'
			}));
		return jsonResponse({ files });
	};

	const route = async (
		request: Request,
		url: URL,
		rule: DriveFixtureRule | undefined
	): Promise<Response> => {
		if (rule && typeof rule.fault === 'object') {
			return errorResponse(rule.fault.status, rule.fault.reason);
		}
		if (revoked) return errorResponse(401);
		const isSession = request.method === 'PUT' && url.pathname.startsWith('/upload/session/');
		if (!isSession && request.headers.get('authorization') !== `Bearer ${accessToken}`) {
			return errorResponse(401);
		}

		if (request.method === 'GET' && url.pathname === '/drive/v3/files') {
			return listChildren(url);
		}
		if (request.method === 'GET' && url.pathname === '/drive/v3/files/generateIds') {
			const count = Number(url.searchParams.get('count') ?? '1');
			return jsonResponse({ ids: Array.from({ length: count }, () => newId()) });
		}
		const fileMatch = /^\/drive\/v3\/files\/([^/]+)(\/permissions)?$/.exec(url.pathname);
		if (request.method === 'GET' && fileMatch) {
			const entry = entries.get(decodeURIComponent(fileMatch[1]));
			if (!entry) return errorResponse(404);
			if (fileMatch[2]) return jsonResponse({ permissions: effectivePermissions(entry) });
			if (url.searchParams.get('alt') === 'media') {
				if (!entry.bytes) return errorResponse(403, 'fileNotDownloadable');
				return new Response(entry.bytes.slice());
			}
			return jsonResponse(resource(entry));
		}
		if (request.method === 'POST' && url.pathname === '/upload/drive/v3/files') {
			return handleSessionStart(request, url, 'create');
		}
		const updateMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
		if (request.method === 'PATCH' && updateMatch) {
			return handleSessionStart(request, url, 'update', decodeURIComponent(updateMatch[1]));
		}
		const sessionMatch = /^\/upload\/session\/([^/]+)$/.exec(url.pathname);
		if (request.method === 'PUT' && sessionMatch) {
			return handleSession(request, sessionMatch[1]);
		}
		return errorResponse(404);
	};

	const record = (request: Request, url: URL): void => {
		requests.push({
			method: request.method,
			pathname: url.pathname,
			search: url.search,
			host: url.hostname
		});
	};

	/** Token endpoint: a healthy grant refreshes; a revoked one answers invalid_grant. */
	const tokenEndpoint = (): Response =>
		revoked
			? jsonResponse({ error: 'invalid_grant' }, 400)
			: jsonResponse({ access_token: accessToken, expires_in: 3600, token_type: 'Bearer' });

	/**
	 * The `DriveFetch` the job and the fake container use. `drop` throws before Drive
	 * applies the request; `lose-response` applies it, then throws.
	 */
	const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		record(request, url);
		if (url.hostname === 'oauth2.googleapis.com') return tokenEndpoint();
		const rule = takeRule(request.method, url.pathname);
		if (rule?.fault === 'drop') throw new TypeError('fetch failed');
		const response = await route(request, url, rule);
		if (rule?.fault === 'lose-response') throw new TypeError('fetch failed');
		return response;
	};

	/**
	 * The same routes over a standard Request, for a standalone server. A lost response is
	 * applied first, then answered 503, as `fetch` applies it and then throws.
	 */
	const handle = async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		record(request, url);
		if (url.hostname === 'oauth2.googleapis.com') return tokenEndpoint();
		const rule = takeRule(request.method, url.pathname);
		if (rule?.fault === 'drop') return errorResponse(503);
		const response = await route(request, url, rule);
		return rule?.fault === 'lose-response' ? errorResponse(503) : response;
	};

	const addFolder = (input: DriveFixtureFolderInput): void => {
		entries.set(input.id, {
			id: input.id,
			name: input.name,
			mimeType: DRIVE_FIXTURE_FOLDER_MIME,
			parents: input.parents ?? [],
			trashed: false,
			appAuthorized: input.appAuthorized ?? true,
			canAddChildren: input.canAddChildren ?? true,
			permissions: input.publicReader ? [{ type: 'anyone', role: 'reader' }] : [],
			bytes: null,
			version: nextVersion()
		});
	};

	const addFile = (input: DriveFixtureFileInput): void => {
		entries.set(input.id, {
			id: input.id,
			name: input.name,
			mimeType: input.mimeType ?? 'application/octet-stream',
			parents: input.parents ?? [],
			trashed: false,
			appAuthorized: input.appAuthorized ?? true,
			canAddChildren: false,
			permissions: [],
			bytes: input.bytes.slice(),
			version: nextVersion()
		});
	};

	/** Changes a file's bytes, as an edit in Drive does. */
	const setBytes = (fileId: string, bytes: Uint8Array): void => {
		const entry = entries.get(fileId);
		if (!entry) throw new Error(`fixture has no file ${fileId}`);
		entry.bytes = bytes.slice();
		entry.version = nextVersion();
	};

	/** Edits item fields that Drive changes outside this app: trash, moves, app access. */
	const patch = (
		id: string,
		changes: Partial<Pick<DriveFixtureEntry, 'trashed' | 'parents' | 'appAuthorized'>>
	): void => {
		const entry = entries.get(id);
		if (!entry) throw new Error(`fixture has no item ${id}`);
		Object.assign(entry, changes);
	};

	const requestCount = (method: string, pathname: RegExp): number =>
		requests.filter((request) => request.method === method && pathname.test(request.pathname))
			.length;

	return {
		accessToken,
		entries,
		requests,
		fetch,
		handle,
		addFolder,
		addFile,
		setBytes,
		patch,
		/** Next matching requests fail as the rule says. Rules are taken in order. */
		inject: (rule: DriveFixtureRule): void => {
			rules.push(rule);
		},
		/** Every later Drive call answers 401, and the token endpoint answers invalid_grant. */
		revoke: (): void => {
			revoked = true;
		},
		/** Creates and resumable updates. Each one is a Drive write. */
		sessionStarts: (): number =>
			requestCount('POST', /^\/upload\/drive\/v3\/files$/) +
			requestCount('PATCH', /^\/upload\/drive\/v3\/files\//),
		requestCount
	};
};

export type DriveProtocolFixture = ReturnType<typeof createDriveProtocolFixture>;
