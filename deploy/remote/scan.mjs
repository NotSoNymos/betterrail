import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import { random } from "./tunnel.mjs";

const page = readFileSync(new URL("./scan.html", import.meta.url));
const decoder = readFileSync(new URL("./node_modules/jsqr/dist/jsQR.js", import.meta.url));
export async function scan(code, submit) {
	const key = random();
	let busy = false;
	const server = http.createServer({ maxHeaderSize: 8192 }, async (req, res) => {
		const nonce = random();
		const host = `127.0.0.1:${server.address().port}`;
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader(
			"Content-Security-Policy",
			`default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; media-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
		);
		if (req.headers.host !== host) return res.writeHead(403).end();
		if (req.method === "GET" && req.url === "/")
			return res
				.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
				.end(page.toString().replace("BR_NONCE", nonce));
		if (req.method === "GET" && req.url === "/jsQR.js")
			return res.writeHead(200, { "Content-Type": "text/javascript" }).end(decoder);
		if (
			req.method !== "POST" ||
			req.headers.origin !== `http://${host}` ||
			req.headers["x-key"] !== key
		)
			return res.writeHead(403).end();
		if (req.url === "/code") return res.end(code);
		if (req.url !== "/pair" || busy) return res.writeHead(403).end();
		busy = true;
		try {
			await submit(req.headers["x-invite"]);
			res.end("OK");
			server.close();
		} catch {
			busy = false;
			res.writeHead(400).end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	console.log(`http://127.0.0.1:${server.address().port}/#${key}`);
	const timer = setTimeout(() => server.close(), 300000);
	await once(server, "close");
	clearTimeout(timer);
}
