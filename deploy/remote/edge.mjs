import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

export function edge(host, ca, port = 18080) {
	if (
		host !== "127.0.0.1" &&
		(!net.isIPv4(host) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host))
	)
		throw new Error("Provide private RELAY_LAN_IP");
	const server = net.createServer((down) => {
		const up = tls.connect({
			host,
			port,
			ca,
			servername: "relay.internal",
			minVersion: "TLSv1.3",
			rejectUnauthorized: true,
		});
		const timer = setTimeout(() => up.destroy(), 7000);
		up.on("error", () => down.destroy());
		down.on("error", () => up.destroy());
		up.on("close", () => {
			clearTimeout(timer);
			down.destroy();
		});
		down.on("close", () => up.destroy());
		up.once("secureConnect", () => {
			clearTimeout(timer);
			down.pipe(up).pipe(down);
		});
	});
	server.maxConnections = 256;
	return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	edge(process.env.RELAY_LAN_IP, readFileSync("/run/secrets/lan_crt")).listen(8080, "0.0.0.0");
