import { describe, expect, it } from 'bun:test';
import { SerialOperationQueue } from './operationQueue';

const deferred = () => {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

describe('SerialOperationQueue', () => {
	it('runs queued operations one at a time, in arrival order', async () => {
		const queue = new SerialOperationQueue();
		const events: string[] = [];
		const releaseFirst = deferred();

		const first = queue.run(new AbortController().signal, async () => {
			events.push('first start');
			await releaseFirst.promise;
			events.push('first end');
		});
		const second = queue.run(new AbortController().signal, async () => {
			events.push('second start');
		});

		await Bun.sleep(10);
		expect(events).toEqual(['first start']);

		releaseFirst.resolve();
		await Promise.all([first, second]);
		expect(events).toEqual(['first start', 'first end', 'second start']);
	});

	it('never runs an operation whose signal aborts while it waits in the queue', async () => {
		const queue = new SerialOperationQueue();
		const releaseFirst = deferred();
		const queuedController = new AbortController();
		let queuedRan = false;

		const first = queue.run(new AbortController().signal, () => releaseFirst.promise);
		const queued = queue.run(queuedController.signal, async () => {
			queuedRan = true;
		});
		queuedController.abort(new Error('deadline'));

		await expect(queued).rejects.toThrow('deadline');
		releaseFirst.resolve();
		await first;

		await queue.run(new AbortController().signal, async () => undefined);
		expect(queuedRan).toBe(false);
	});

	it('releases the lock after an operation fails', async () => {
		const queue = new SerialOperationQueue();

		await expect(
			queue.run(new AbortController().signal, async () => {
				throw new Error('boom');
			})
		).rejects.toThrow('boom');

		await expect(queue.run(new AbortController().signal, async () => 'next')).resolves.toBe(
			'next'
		);
	});
});
