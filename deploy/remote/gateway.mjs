import http from "node:http";
import { random } from "./tunnel.mjs";

const page = `<!doctype html><meta name="viewport" content="width=device-width"><title>BetterRail</title>
<script>
const key=location.hash.slice(1);
history.replaceState(null,"","/");
fetch("/_br_unlock",{method:"POST",headers:{"X-Remote-Key":key}})
.then(r=>{if(r.ok) location.replace("/");else document.body.textContent="Open the link from BetterRail Remote."})
</script><body>BetterRail</body>`;

export function gateway(getMux) {
	let secret = random();
	const entry = secret;
	const cookie = `br_${random().slice(0, 12)}=${random()}`;
	const server = http.createServer();
	server.maxConnections = 64;
	function handle(req, res, head) {
		const upgrade = head !== undefined;
		const local = `127.0.0.1:${server.address().port}`;
		const origin = `http://${local}`;
		const reject = (code = 403) => {
			if (upgrade) return res.destroy();
			if (res.headersSent) return res.destroy();
			res.writeHead(code, { "Cache-Control": "no-store" }).end();
		};
		const h = req.headers;
		if (
			h.host !== local ||
			!req.url.startsWith("/") ||
			req.url.startsWith("//") ||
			(h.origin !== undefined && h.origin !== origin) ||
			(h["sec-fetch-site"] && !["none", "same-origin"].includes(h["sec-fetch-site"])) ||
			(upgrade && (h.origin !== origin || h.upgrade?.toLowerCase() !== "websocket"))
		)
			return reject();
		if (!upgrade && req.url === "/_br_open" && req.method === "GET") {
			res
				.writeHead(200, {
					"Content-Type": "text/html",
					"Cache-Control": "no-store",
					"Referrer-Policy": "no-referrer",
					"Content-Security-Policy":
						"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
				})
				.end(page);
			return;
		}
		if (
			!upgrade &&
			req.url === "/_br_unlock" &&
			req.method === "POST" &&
			h.origin === origin &&
			secret &&
			h["x-remote-key"] === secret
		) {
			secret = null;
			res
				.writeHead(204, {
					"Set-Cookie": `${cookie}; HttpOnly; SameSite=Strict; Path=/`,
					"Cache-Control": "no-store",
				})
				.end();
			return;
		}
		if (!h.cookie?.split(/;\s*/).includes(cookie)) return reject();
		const mux = getMux();
		if (!mux || mux.closed || mux.destroyed) return reject(503);
		const headers = { ...h };
		for (const name of [
			"cookie",
			"authorization",
			"proxy-authorization",
			"proxy-connection",
			"transfer-encoding",
			"connection",
			"x-remote-key",
			"forwarded",
			"x-forwarded-host",
			"x-forwarded-for",
		])
			delete headers[name];
		if (upgrade) headers.connection = "Upgrade";
		const upstream = http.request({
			method: req.method,
			path: req.url,
			headers,
			createConnection: (_opts, done) => {
				const stream = mux.request({ ":method": "CONNECT", ":authority": "betterrail" });
				let pending = true;
				stream.once("close", () => {
					if (pending) done(new Error("Tunnel closed"));
				});
				stream.on("error", () => stream.destroy());
				stream.once("response", (reply) => {
					if (reply[":status"] !== 200) return stream.destroy();
					pending = false;
					done(null, stream);
				});
			},
		});
		upstream.on("error", () => reject(502));
		upstream.on("response", (response) => {
			if (upgrade) {
				response.destroy();
				return reject();
			}
			delete response.headers["set-cookie"];
			res.writeHead(response.statusCode, {
				...response.headers,
				"cache-control": "no-store",
				"x-frame-options": "SAMEORIGIN",
			});
			response.on("error", () => res.destroy());
			response.pipe(res);
		});
		upstream.on("upgrade", (response, peer, extra) => {
			if (!upgrade) {
				peer.destroy();
				return reject();
			}
			res.write("HTTP/1.1 101 Switching Protocols\r\n");
			for (const [name, value] of Object.entries(response.headers))
				if (name !== "set-cookie") res.write(`${name}: ${value}\r\n`);
			res.write("\r\n");
			if (extra.length) res.write(extra);
			if (head.length) peer.write(head);
			peer.on("error", () => res.destroy());
			res.on("error", () => peer.destroy());
			peer.on("close", () => res.destroy());
			res.on("close", () => peer.destroy());
			res.pipe(peer).pipe(res);
		});
		res.on("close", () => upstream.destroy());
		req.on("error", () => upstream.destroy());
		req.pipe(upstream);
	}
	server.on("request", (req, res) => handle(req, res));
	server.on("upgrade", handle);
	return { server, entry };
}
