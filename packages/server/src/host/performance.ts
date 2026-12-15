import { codexAdmissionSnapshot } from "../agent";

const intervalMs = 1000;

export function monitorPerformance() {
	let previous = performance.now();
	let samples = 0;
	let maxLagMs = 0;
	let stalls = 0;
	let lagMs = 0;
	let maxRssBytes = process.memoryUsage.rss();
	const timer = setInterval(() => {
		const now = performance.now();
		lagMs = Math.max(0, Math.round(now - previous - intervalMs));
		previous = now;
		maxLagMs = Math.max(lagMs, maxLagMs);
		if (lagMs >= 250) stalls++;
		samples++;
		maxRssBytes = Math.max(maxRssBytes, process.memoryUsage.rss());
	}, intervalMs);
	timer.unref();
	return {
		snapshot() {
			const { rss, heapUsed, external } = process.memoryUsage();
			return {
				intervalMs,
				samples,
				lagMs,
				maxLagMs,
				stallsOver250ms: stalls,
				rssBytes: rss,
				maxRssBytes: Math.max(maxRssBytes, rss),
				heapUsedBytes: heapUsed,
				externalBytes: external,
				codexAdmission: codexAdmissionSnapshot(),
			};
		},
		stop() {
			clearInterval(timer);
		},
	};
}
