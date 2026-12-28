import { browser } from '@wdio/globals';

// `value` answers every call; `queue` answers the first calls in order before it. `rejects`
// answers with a Tauri error instead, so the renderer's invoke rejects.
type Answer = { value: unknown; queue?: unknown[]; rejects?: boolean };
export type Answers = Record<string, Answer>;
type NativeCall = { cmd: string; args: Record<string, unknown> | null };

// Tauri sends each command as a fetch to ipc://localhost/<command> (http://ipc.localhost on
// Windows) and resolves with the response body. The page's internals object is locked, so this
// replaces window.fetch for that route only: the listed commands answer with fixed envelopes and
// never reach the native command, while every other command and request goes to the real
// backend. Calls to the stubbed commands are recorded for assertions.
export const stubNativeCommands = async (answers: Answers): Promise<void> => {
	await browser.execute((table: Answers) => {
		const page = window as unknown as { __dtxNativeCalls: NativeCall[] };
		const calls: NativeCall[] = [];
		page.__dtxNativeCalls = calls;
		const realFetch = window.fetch.bind(window);
		const queues = new Map<string, unknown[]>();
		for (const [cmd, answer] of Object.entries(table)) {
			queues.set(cmd, [...(answer.queue ?? [])]);
		}
		window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url =
				typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			const match = /^(?:ipc:\/\/localhost|http:\/\/ipc\.localhost)\/([^/?#]+)$/.exec(url);
			const cmd = match ? decodeURIComponent(match[1]) : null;
			if (cmd === null || !Object.hasOwn(table, cmd)) return realFetch(input, init);
			const args =
				typeof init?.body === 'string'
					? (JSON.parse(init.body) as Record<string, unknown>)
					: null;
			calls.push({ cmd, args });
			const queue = queues.get(cmd) ?? [];
			const answer = table[cmd];
			const next = queue.length > 0 ? queue.shift() : answer?.value;
			// Tauri settles the call from the header: without "ok" the invoke rejects.
			const headers: Record<string, string> = { 'Content-Type': 'application/json' };
			if (!answer?.rejects) headers['Tauri-Response'] = 'ok';
			return Promise.resolve(new Response(JSON.stringify(next), { status: 200, headers }));
		};
	}, answers);
};

const nativeCalls = (cmd: string): Promise<NativeCall[]> =>
	browser.execute<NativeCall[], [string]>(
		(name: string) =>
			(
				(window as unknown as { __dtxNativeCalls?: NativeCall[] }).__dtxNativeCalls ?? []
			).filter((call) => call.cmd === name),
		cmd
	);

export const waitForCalls = async (cmd: string, count: number): Promise<NativeCall[]> => {
	let calls: NativeCall[] = [];
	await browser.waitUntil(
		async () => {
			calls = await nativeCalls(cmd);
			return calls.length >= count;
		},
		{ timeout: 10_000, interval: 100, timeoutMsg: `Expected ${count} ${cmd} call(s)` }
	);
	return calls;
};
