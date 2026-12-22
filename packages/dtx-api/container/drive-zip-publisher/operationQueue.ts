type Waiter = {
	grant: () => void;
};

/**
 * Runs one operation at a time, in arrival order. A caller whose signal aborts while
 * it waits leaves the queue without its operation ever starting.
 */
export class SerialOperationQueue {
	private busy = false;
	private readonly waiters: Waiter[] = [];

	async run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
		await this.acquire(signal);
		try {
			signal.throwIfAborted();
			return await operation();
		} finally {
			this.release();
		}
	}

	private acquire(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		if (!this.busy) {
			this.busy = true;
			return Promise.resolve();
		}

		return new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				const index = this.waiters.indexOf(waiter);
				if (index !== -1) {
					this.waiters.splice(index, 1);
				}
				reject(signal.reason);
			};
			const waiter: Waiter = {
				grant: () => {
					signal.removeEventListener('abort', onAbort);
					resolve();
				}
			};
			signal.addEventListener('abort', onAbort, { once: true });
			this.waiters.push(waiter);
		});
	}

	/** Hands the lock straight to the next waiter, or frees it. */
	private release(): void {
		const next = this.waiters.shift();
		if (next) {
			next.grant();
		} else {
			this.busy = false;
		}
	}
}
