#!/usr/bin/env bun
/**
 * The agent's dev server in the Send what you see lab (drive.ts starts it as the agent would: a
 * named `bash` service). It serves the board the agent builds, plus what a hostile or careless dev
 * server does to a preview (architecture §6.37):
 *   /           the board (`<dir>/index.html`)
 *   /redirect   302 to https://example.com/redirected (the preview tab must stay)
 *   /away       a page whose script sets `location.href` to https://example.com/away
 *   /exit       answers, then the server exits by itself (a crash: no Services action)
 *
 *   bun site.ts <dir> <bind address> <port>
 */
import { readFileSync } from "node:fs";

const [dir, hostname = "127.0.0.1", port = "47833"] = process.argv.slice(2);
if (!dir) {
	console.error("usage: bun site.ts <dir> <bind address> <port>");
	process.exit(64);
}
const html = (body: string) => new Response(`<!doctype html><meta charset="utf-8"><title>Board · dev</title>${body}`, { headers: { "content-type": "text/html; charset=utf-8" } });

const server = Bun.serve({
	hostname,
	port: Number(port),
	fetch(req) {
		const { pathname } = new URL(req.url);
		switch (pathname) {
			case "/":
			case "/index.html":
				return new Response(readFileSync(`${dir}/index.html`), { headers: { "content-type": "text/html; charset=utf-8" } });
			case "/redirect":
				return new Response(null, { status: 302, headers: { location: "https://example.com/redirected" } });
			case "/away":
				return html(`<p>Leaving…</p><script>setTimeout(() => { location.href = "https://example.com/away"; }, 50)</script>`);
			case "/exit":
				setTimeout(() => process.exit(3), 50);
				return html("<p>Bye</p>");
			default:
				return new Response("not found", { status: 404 });
		}
	},
});
console.log(`site ready on http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port}/`);
