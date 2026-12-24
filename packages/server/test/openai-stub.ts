/**
 * A tiny OpenAI-compatible server for tests (also used by packages/e2e): GET /v1/models and POST /v1/chat/completions
 * (streamed SSE or plain JSON). A wrong bearer gets OpenAI's 401 error body. Answers say which model spoke.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface StubOptions {
	/** Required bearer; undefined = keyless. */
	key?: string;
	/** The /models payload; undefined = 404 (no model list). */
	models?: unknown;
	/** Answer text for a request (default: `stub <model> says: <last user text>`). */
	reply?: (model: string, lastUser: string) => string;
	host?: string;
}

export interface Stub {
	baseUrl: string;
	requests: { method: string; path: string; auth?: string; body?: Record<string, unknown> }[];
	close(): Promise<void>;
}

export const DEFAULT_STUB_MODELS = {
	object: "list",
	data: [
		{ id: "stub-small", object: "model", owned_by: "stub", meta: { n_ctx: 16384 } },
		{ id: "stub-large", object: "model", owned_by: "stub", context_length: 131072, max_output_tokens: 16384, capabilities: ["vision"], supported_parameters: ["reasoning"] },
	],
};

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

function lastUserText(body: Record<string, unknown>): string {
	const messages = Array.isArray(body.messages) ? (body.messages as { role: string; content: unknown }[]) : [];
	const user = [...messages].reverse().find((m) => m.role === "user");
	if (!user) return "";
	if (typeof user.content === "string") return user.content;
	if (Array.isArray(user.content)) return user.content.map((p: { text?: string }) => p.text ?? "").join("");
	return "";
}

export async function startOpenAIStub(options: StubOptions = {}): Promise<Stub> {
	const requests: Stub["requests"] = [];
	const server: Server = createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://stub");
		const text = req.method === "POST" ? await readBody(req) : "";
		let body: Record<string, unknown> | undefined;
		try {
			body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
		} catch {
			body = undefined;
		}
		const auth = req.headers.authorization;
		requests.push({ method: req.method ?? "GET", path: url.pathname, ...(auth ? { auth } : {}), ...(body ? { body } : {}) });
		if (options.key !== undefined && auth !== `Bearer ${options.key}`) {
			const given = (auth ?? "").replace(/^Bearer\s+/, "");
			res.writeHead(401, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						message: `Incorrect API key provided: ${given.slice(0, 3)}***${given.slice(-2)}. You can find your API key at https://stub.invalid/keys.`,
						type: "invalid_request_error",
						code: "invalid_api_key",
					},
				}),
			);
			return;
		}
		if (req.method === "GET" && url.pathname === "/v1/models") {
			if (options.models === undefined) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "not found" } }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify(options.models));
			return;
		}
		if (req.method === "POST" && url.pathname === "/v1/chat/completions" && body) {
			const model = String(body.model ?? "?");
			const answer = (options.reply ?? ((m, u) => `stub ${m} says: ${u.slice(0, 60)}`))(model, lastUserText(body));
			const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };
			if (body.stream === true) {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
					`data: ${JSON.stringify({ id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
				res.write(chunk({ role: "assistant", content: "" }, null));
				for (const part of answer.match(/.{1,12}/gs) ?? []) res.write(chunk({ content: part }, null));
				res.write(chunk({}, "stop"));
				res.write(`data: ${JSON.stringify({ id: "chatcmpl-stub", object: "chat.completion.chunk", created: 0, model, choices: [], usage })}\n\n`);
				res.end("data: [DONE]\n\n");
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id: "chatcmpl-stub", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }], usage }));
			return;
		}
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { message: `no route ${req.method} ${url.pathname}` } }));
	});
	await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}
