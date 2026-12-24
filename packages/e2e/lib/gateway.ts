/**
 * A preview gateway (tests/proxy-origins.spec.ts, tests/browser-live.spec.ts): HTTP forwarded
 * with the browser's cookies, Host and Origin rewritten to the target's own; a WebSocket accepted from the browser and
 * re-opened upstream with Origin = the target's address, the browser's subprotocols, and NO cookie.
 */
import { createServer, request, type Server } from "node:http";
import WebSocket, { WebSocketServer } from "ws";

export interface GatewayLog {
	/** Per socket: the subprotocols offered, whether the browser sent the session cookie (dropped upstream), and what the daemon selected. */
	upstream: { path: string; protocols: string[]; browserCookie: boolean; selected: string; closeCode?: number }[];
}

/**
 * A preview gateway: HTTP is forwarded with the browser's cookies, Host and Origin rewritten to
 * the target's own; a WebSocket is accepted from the browser (answering the first offered subprotocol) and re-opened
 * upstream with Origin = the target's address, the browser's subprotocols, and no cookie.
 */
export function startGateway(target: URL): Promise<{ server: Server; port: number; log: GatewayLog }> {
	const log: GatewayLog = { upstream: [] };
	const server = createServer((req, res) => {
		const headers = { ...req.headers, host: target.host };
		if (headers.origin !== undefined) headers.origin = target.origin;
		if (typeof headers.referer === "string") headers.referer = headers.referer.replace(/^http:\/\/[^/]+/, target.origin);
		const up = request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers }, (r) => {
			res.writeHead(r.statusCode ?? 502, r.headers);
			r.pipe(res);
		});
		up.on("error", () => res.writeHead(502).end());
		req.pipe(up);
	});
	const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => protocols.values().next().value ?? false });
	server.on("upgrade", (req, socket, head) => {
		const protocols = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim()).filter(Boolean);
		wss.handleUpgrade(req, socket, head, (client) => {
			const entry: GatewayLog["upstream"][number] = { path: req.url ?? "", protocols, browserCookie: String(req.headers.cookie ?? "").includes("jeffi_session="), selected: "" };
			log.upstream.push(entry);
			// No headers but Origin: the browser's cookie stays behind.
			const up = new WebSocket(`ws://${target.host}${req.url}`, protocols, { origin: target.origin });
			const pending: [WebSocket.RawData, boolean][] = [];
			client.on("message", (data, binary) => (up.readyState === WebSocket.OPEN ? up.send(data, { binary }) : pending.push([data, binary])));
			up.on("open", () => {
				entry.selected = up.protocol;
				for (const [data, binary] of pending.splice(0)) up.send(data, { binary });
			});
			up.on("message", (data, binary) => client.send(data, { binary }));
			const safe = (code: number) => (code === 1005 || code === 1006 || code === 1015 ? 1011 : code);
			up.on("close", (code, reason) => {
				entry.closeCode = code;
				client.close(safe(code), reason);
			});
			client.on("close", (code, reason) => (up.readyState === WebSocket.CONNECTING ? up.terminate() : up.close(safe(code), reason)));
			up.on("error", () => client.terminate());
			client.on("error", () => up.terminate());
		});
	});
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, log })));
}

