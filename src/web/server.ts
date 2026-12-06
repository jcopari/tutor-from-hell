import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { TutorStore } from "../store/sqlite.ts";
import { handleApiRequest } from "./api.ts";

const MAX_BODY_BYTES = 1024 * 1024;

function readRequestBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				reject(new Error("Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
		req.on("error", reject);
	});
}

export interface WebServerHandle {
	start(port?: number, host?: string): Promise<{ url: string; host: string; port: number }>;
	stop(): Promise<void>;
}

export function createWebServer(store: TutorStore): WebServerHandle {
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		try {
			const method = req.method ?? "GET";
			const rawUrl = req.url ?? "/";
			const bodyText =
				method === "POST" || method === "PUT" || method === "PATCH"
					? await readRequestBody(req)
					: "";
			const out = handleApiRequest(store, method, rawUrl, bodyText);
			res.writeHead(out.status, {
				"content-type": out.contentType,
				"cache-control": "no-store",
			});
			res.end(out.body);
		} catch (err) {
			res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
			res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
		}
	});

	return {
		start(port = 4173, host = "127.0.0.1") {
			return new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, host, () => {
					server.removeListener("error", reject);
					const addr = server.address();
					const actualPort = typeof addr === "object" && addr ? addr.port : port;
					resolve({
						host,
						port: actualPort,
						url: `http://${host}:${actualPort}`,
					});
				});
			});
		},
		stop() {
			return new Promise((resolve, reject) => {
				if (!server.listening) {
					resolve();
					return;
				}
				server.close((err) => {
					if (err) reject(err);
					else resolve();
				});
				server.closeAllConnections();
			});
		},
	};
}
