// Match billion-context's default decoded-body budget. Count the full request before
// zstd or previous_response_id because the proxy can reconstruct the entire input.
const largeBytes = 32 * 1024 * 1024;
const maxActive = 2;
const maxWaiting = 8;
const maxRetries = 4;
const maxDelayMs = 60_000;

type Waiter = { since: number; grant(): void };
type Release = () => void;
const aborted = () => new Error("Request was aborted");

function sleep(ms: number, signal?: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(aborted());
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", cancel);
			resolve();
		}, ms);
		function cancel() {
			clearTimeout(timer);
			reject(aborted());
		}
		signal?.addEventListener("abort", cancel, { once: true });
	});
}

export function createCodexAdmission({ waitMs = 120_000, delay = sleep } = {}) {
	const waiting: Waiter[] = [];
	let active = 0;
	const totals = {
		queued: 0,
		waitMs: 0,
		maxWaitMs: 0,
		cancelled: 0,
		timedOut: 0,
		rejected: 0,
		busy: 0,
		retries: 0,
		exhausted: 0,
	};

	function grant(): Release {
		active++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			active--;
			waiting.shift()?.grant();
		};
	}

	function acquire(signal?: AbortSignal): Promise<Release> {
		if (signal?.aborted) return Promise.reject(aborted());
		if (active < maxActive) return Promise.resolve(grant());
		if (waiting.length >= maxWaiting) {
			totals.rejected++;
			return Promise.reject(new Error("Large Codex request queue is full"));
		}
		totals.queued++;
		return new Promise((resolve, reject) => {
			const waiter = {
				since: performance.now(),
				grant() {
					cleanup();
					resolve(grant());
				},
			};
			const timer = setTimeout(() => {
				totals.timedOut++;
				remove(new Error("Large Codex request queue wait expired"));
			}, waitMs);
			function cleanup() {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
				const elapsed = Math.round(performance.now() - waiter.since);
				totals.waitMs += elapsed;
				totals.maxWaitMs = Math.max(totals.maxWaitMs, elapsed);
			}
			function remove(error: Error) {
				waiting.splice(waiting.indexOf(waiter), 1);
				cleanup();
				reject(error);
			}
			function cancel() {
				totals.cancelled++;
				remove(aborted());
			}
			waiting.push(waiter);
			signal?.addEventListener("abort", cancel, { once: true });
		});
	}

	async function begin(bytes: number, signal?: AbortSignal) {
		let release = bytes > largeBytes ? await acquire(signal) : undefined;
		let retries = 0;
		return {
			release() {
				release?.();
				release = undefined;
			},
			isBusy(status: number, error?: { type?: string; stage?: string }) {
				return status === 503 && error?.type === "request_body_busy" && error.stage === "decode";
			},
			async retry(retryAfterMs = 0, limitMs = maxDelayMs) {
				totals.busy++;
				const backoff = 1000 * 2 ** retries + Math.floor(Math.random() * 250);
				const ms = Math.max(retryAfterMs, backoff);
				if (retries >= maxRetries || ms > maxDelayMs || (limitMs > 0 && ms > limitMs)) {
					totals.exhausted++;
					return false;
				}
				// Give the next waiter a turn. Even a small wire body may expand at the proxy.
				release?.();
				release = undefined;
				try {
					await delay(ms, signal);
				} catch (error) {
					if (signal?.aborted) totals.cancelled++;
					throw error;
				}
				release = await acquire(signal);
				retries++;
				totals.retries++;
				return true;
			},
		};
	}

	return {
		begin,
		snapshot() {
			return {
				activeLarge: active,
				waitingLarge: waiting.length,
				oldestWaitMs: waiting[0] ? Math.round(performance.now() - waiting[0].since) : 0,
				...totals,
			};
		},
	};
}

// Pi can be loaded through several provider entry points in the same engine.
const key = Symbol.for("betterrail.codex.admission.v1");
const registry = globalThis as typeof globalThis & {
	[key]?: ReturnType<typeof createCodexAdmission>;
};
registry[key] ??= createCodexAdmission();
export const codexAdmissionSnapshot = registry[key].snapshot;
