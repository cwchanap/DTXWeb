/**
 * Local stand-in for the Google Drive endpoints the container uses: media download,
 * resumable create and update, chunk upload and status query. Tests and the smoke
 * check run it over real HTTP through the container's `DRIVE_API_ORIGIN` override.
 * It is not part of the container image.
 */

export type FakeDriveFault =
	/** Answer 503 without keeping the chunk. */
	| 'unavailable'
	/** Keep the chunk, then answer 503, so the status query reports it as received. */
	| 'store-then-unavailable'
	/** Answer 404 and forget the session, as an expired resumable session does. */
	| 'expire-session'
	/** Answer 403 with a rate-limit reason and keep nothing: a transient refusal. */
	| 'rate-limited'
	/** Answer 403 with storageQuotaExceeded and keep nothing: Drive is full, not a dead session. */
	| 'quota-exceeded'
	/** Answer 401 and keep nothing: the access token was rejected. */
	| 'unauthorized'
	/** Answer 308 with the offset Drive already holds and keep nothing: no progress. */
	| 'no-progress';

/** A Drive error status, with the first `errors[].reason` Google would attach to it. */
export type FakeDriveFailure = { status: number; reason?: string };

export type FakeDriveFile = {
	id: string;
	name: string;
	parents: string[];
	bytes: Uint8Array;
};

export type FakeDriveRequest = {
	method: string;
	pathname: string;
};

export type FakeDrive = {
	/** Origin the container should use as `DRIVE_API_ORIGIN`. */
	origin: string;
	token: string;
	files: Map<string, FakeDriveFile>;
	requests: FakeDriveRequest[];
	/** Consumed one per chunk upload, in order. `'ok'` lets that chunk through. */
	faults: Array<FakeDriveFault | 'ok'>;
	/** Added latency, in milliseconds, before answering a download or a chunk. */
	delays: { downloadMs: number; chunkMs: number };
	/** Answer a media download of this file ID with the given error instead of its bytes. */
	downloadStatus: Map<string, FakeDriveFailure>;
	/**
	 * Send this many bytes of a media download, then break the connection before the declared
	 * length arrives, as a dropped socket does.
	 */
	truncateDownloads: Map<string, number>;
	/** Consumed by each session start (create or update), in order. `'ok'` lets that start through. */
	startFaults: Array<FakeDriveFailure | 'ok'>;
	/** Number of resumable sessions started (create or update). */
	sessionsStarted: number;
	/** Number of status queries answered (empty PUT with `bytes *\/total`). */
	statusQueries: number;
	stop(): void;
};

export type StartFakeDriveOptions = {
	token?: string;
	hostname?: string;
	port?: number;
	/** Origin given to the container. Defaults to the bound address on 127.0.0.1. */
	origin?: string;
};

type Session = {
	fileId: string;
	kind: 'create' | 'update';
	name: string;
	parents: string[];
	total: number;
	buffer: Uint8Array;
	received: number;
	expired: boolean;
	completed: boolean;
};

/** Google-shaped error body. Tests check that it never reaches a container response. */
const GOOGLE_ERROR_MARKER = 'GOOGLE-RESPONSE-BODY-MUST-NOT-LEAK';

const googleError = (status: number, reason?: string): Response =>
	new Response(
		JSON.stringify({
			error: {
				code: status,
				message: GOOGLE_ERROR_MARKER,
				errors: reason ? [{ reason, message: GOOGLE_ERROR_MARKER }] : []
			}
		}),
		{ status, headers: { 'Content-Type': 'application/json' } }
	);

/** Sends `sentBytes` of a body declared at full length, then breaks the connection. */
const truncatedResponse = (bytes: Uint8Array, sentBytes: number): Response =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes.slice(0, sentBytes));
				setTimeout(() => controller.error('connection dropped'), 20);
			}
		}),
		{ headers: { 'Content-Length': String(bytes.byteLength) } }
	);

const pause = (milliseconds: number): Promise<void> =>
	milliseconds > 0
		? new Promise((resolve) => setTimeout(resolve, milliseconds))
		: Promise.resolve();

const randomId = (): string => `fake${crypto.randomUUID().replaceAll('-', '')}`;

export const startFakeDrive = (options: StartFakeDriveOptions = {}): FakeDrive => {
	const token = options.token ?? 'test-token';
	const files = new Map<string, FakeDriveFile>();
	const sessions = new Map<string, Session>();
	const requests: FakeDriveRequest[] = [];

	const fake: FakeDrive = {
		origin: '',
		token,
		files,
		requests,
		faults: [],
		delays: { downloadMs: 0, chunkMs: 0 },
		downloadStatus: new Map(),
		truncateDownloads: new Map(),
		startFaults: [],
		sessionsStarted: 0,
		statusQueries: 0,
		stop: () => server.stop(true)
	};

	const sessionUri = (sessionId: string): string => `${fake.origin}/upload/session/${sessionId}`;

	const resumeResponse = (session: Session): Response =>
		new Response(null, {
			status: 308,
			headers: session.received > 0 ? { Range: `bytes=0-${session.received - 1}` } : {}
		});

	const startSession = async (
		request: Request,
		fileId: string,
		kind: 'create' | 'update',
		name: string,
		parents: string[]
	): Promise<Response> => {
		const startFault = fake.startFaults.shift() ?? 'ok';
		if (startFault !== 'ok') {
			return googleError(startFault.status, startFault.reason);
		}
		const total = Number(request.headers.get('x-upload-content-length'));
		const sessionId = randomId();
		sessions.set(sessionId, {
			fileId,
			kind,
			name,
			parents,
			total,
			buffer: new Uint8Array(total),
			received: 0,
			expired: false,
			completed: false
		});
		fake.sessionsStarted += 1;
		return new Response(null, { status: 200, headers: { Location: sessionUri(sessionId) } });
	};

	const handleCreate = async (request: Request): Promise<Response> => {
		const body = (await request.json()) as { id?: string; name?: string; parents?: string[] };
		const fileId = body.id ?? randomId();
		if (files.has(fileId)) {
			return googleError(409);
		}
		return startSession(request, fileId, 'create', body.name ?? '', body.parents ?? []);
	};

	const handleUpdate = async (request: Request, fileId: string): Promise<Response> => {
		const existing = files.get(fileId);
		if (!existing) {
			return googleError(404);
		}
		return startSession(request, fileId, 'update', existing.name, existing.parents);
	};

	const handleSession = async (request: Request, sessionId: string): Promise<Response> => {
		const session = sessions.get(sessionId);
		if (!session || session.expired) {
			return googleError(404);
		}

		const range = request.headers.get('content-range') ?? '';
		const statusQuery = /^bytes \*\/(\d+)$/.exec(range);
		if (statusQuery) {
			fake.statusQueries += 1;
			if (session.completed) {
				return Response.json({ id: session.fileId, name: session.name }, { status: 200 });
			}
			return resumeResponse(session);
		}

		const chunk = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
		if (!chunk) {
			return googleError(400);
		}
		const start = Number(chunk[1]);
		const end = Number(chunk[2]);
		const body = new Uint8Array(await request.arrayBuffer());
		await pause(fake.delays.chunkMs);

		const fault = fake.faults.shift() ?? 'ok';
		if (fault === 'expire-session') {
			session.expired = true;
			return googleError(404);
		}
		if (fault === 'unavailable') {
			return googleError(503);
		}
		if (fault === 'rate-limited') {
			return googleError(403, 'rateLimitExceeded');
		}
		if (fault === 'quota-exceeded') {
			return googleError(403, 'storageQuotaExceeded');
		}
		if (fault === 'unauthorized') {
			return googleError(401);
		}
		if (fault === 'no-progress') {
			return resumeResponse(session);
		}
		if (start !== session.received || body.byteLength !== end - start + 1) {
			return resumeResponse(session);
		}

		session.buffer.set(body, start);
		session.received = end + 1;
		if (session.received >= session.total) {
			// The final chunk completes the file before any injected failure, so a lost final
			// response leaves a finished file on Drive, as it does in production.
			session.completed = true;
			files.set(session.fileId, {
				id: session.fileId,
				name: session.name,
				parents: session.parents,
				bytes: session.buffer
			});
		}
		if (fault === 'store-then-unavailable') {
			return googleError(503);
		}
		if (!session.completed) {
			return resumeResponse(session);
		}
		return Response.json({ id: session.fileId, name: session.name }, { status: 200 });
	};

	const handle = async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		requests.push({ method: request.method, pathname: url.pathname });

		// Chunk requests to a session URI are authenticated by the URI itself, as the
		// resumable upload guide describes; only the session-starting calls need a token.
		const isSessionRequest =
			request.method === 'PUT' && url.pathname.startsWith('/upload/session/');
		if (!isSessionRequest && request.headers.get('authorization') !== `Bearer ${token}`) {
			return googleError(401);
		}

		if (request.method === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
			const fileId = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
			await pause(fake.delays.downloadMs);
			const forcedFailure = fake.downloadStatus.get(fileId);
			if (forcedFailure !== undefined) {
				return googleError(forcedFailure.status, forcedFailure.reason);
			}
			const file = files.get(fileId);
			if (!file) {
				return googleError(404);
			}
			const truncateAt = fake.truncateDownloads.get(fileId);
			return truncateAt === undefined
				? new Response(file.bytes)
				: truncatedResponse(file.bytes, truncateAt);
		}
		if (request.method === 'POST' && url.pathname === '/upload/drive/v3/files') {
			return handleCreate(request);
		}
		if (request.method === 'PATCH' && url.pathname.startsWith('/upload/drive/v3/files/')) {
			const fileId = decodeURIComponent(url.pathname.slice('/upload/drive/v3/files/'.length));
			return handleUpdate(request, fileId);
		}
		if (request.method === 'PUT' && url.pathname.startsWith('/upload/session/')) {
			return handleSession(request, url.pathname.slice('/upload/session/'.length));
		}
		return new Response('Not found', { status: 404 });
	};

	const server = Bun.serve({
		hostname: options.hostname ?? '127.0.0.1',
		port: options.port ?? 0,
		// Stalled downloads (delays.downloadMs) send no bytes for a while; Bun's 10 second default
		// would reset them and hide the behaviour under test.
		idleTimeout: 255,
		fetch: handle
	});
	fake.origin = options.origin ?? `http://127.0.0.1:${server.port}`;
	return fake;
};

/** Adds a source file that the container can download by ID. */
export const seedFakeDriveFile = (
	fake: FakeDrive,
	file: { id: string; name?: string; bytes: Uint8Array }
): void => {
	fake.files.set(file.id, {
		id: file.id,
		name: file.name ?? file.id,
		parents: [],
		bytes: file.bytes
	});
};
