// reader-aloud: Obsidian's requestUrl as a Transport. No CORS limits; its own timeout.

import { requestUrl } from "obsidian";
import type { HttpRequest, HttpResponse, Transport } from "./types";

/** Resolves for every HTTP status. Rejects with an Error named "TimeoutError", or a network Error. */
export function obsidianTransport(): Transport {
	return (req: HttpRequest): Promise<HttpResponse> => new Promise((resolve, reject) => {
		let done = false;
		const timer = window.setTimeout(() => {
			if (done) return;
			done = true;
			const err = new Error("The request timed out.");
			err.name = "TimeoutError";
			reject(err);
		}, req.timeoutMs);
		const settle = (fn: () => void): void => {
			if (done) return;
			done = true;
			window.clearTimeout(timer);
			fn();
		};
		requestUrl({
			url: req.url,
			method: req.method,
			headers: req.headers,
			body: req.body,
			contentType: req.body === undefined ? undefined : "application/json",
			throw: false,
		}).then(
			(res) => settle(() => resolve({ status: res.status, headers: res.headers ?? {}, bytes: res.arrayBuffer })),
			(err: unknown) => settle(() => reject(err instanceof Error ? err : new Error("The request failed."))),
		);
	});
}
