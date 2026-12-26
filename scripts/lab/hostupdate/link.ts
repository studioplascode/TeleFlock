#!/usr/bin/env bun
/**
 * A phone's connection in front of a lab's sshd: every connection to --listen goes on to --to, both on
 * loopback, at the link's speed. All connections share it, as they share a radio.
 * Usage: bun link.ts --listen PORT --to PORT --control PORT [--up KB/s] [--down KB/s] [--delay ms]
 *   --up, --down   speed towards the host and back (default 100 and 400; 0 = no limit)
 *   --delay        one way (default 40)
 * Control (HTTP on 127.0.0.1:<control>), every answer is the link's state {up, down, delay, frozen, open, sentUp, sentDown}:
 *   GET  /                              the state; sentUp, sentDown: bytes that got through so far
 *   POST /set?up=…&down=…&delay=…       another speed
 *   POST /freeze                        nothing moves any more and nobody is told: the app was put to sleep
 *   POST /cut                           every connection drops (a frozen link moves again)
 */
import { connect, createServer, type Socket } from "node:net";

const argv = process.argv.slice(2);
const arg = (name: string, fallback?: number) => {
	const at = argv.indexOf(`--${name}`);
	const v = at < 0 ? fallback : Number(argv[at + 1]);
	if (v === undefined || !Number.isFinite(v) || v < 0) {
		console.error(`link: --${name} needs a number`);
		process.exit(64);
	}
	return v;
};
/** What fits a packet: a rate shows as steps of this size. */
const PIECE = 1400;
/** What a direction holds back before the sender feels it, as a radio's buffer does. */
const BUFFER = 64 * 1024;

type Way = { rate: number; freeAt: number; sent: number };
const listen = arg("listen"), to = arg("to"), control = arg("control");
const way = { up: { rate: arg("up", 100), freeAt: 0, sent: 0 } as Way, down: { rate: arg("down", 400), freeAt: 0, sent: 0 } as Way };
let delay = arg("delay", 40);
let frozen = false;
const open = new Set<Socket>();
const wake = new Set<() => void>();

function carry(from: Socket, dest: Socket, w: Way) {
	const queue: { at: number; data: Buffer }[] = [];
	let held = 0;
	let timer: Timer | undefined;
	const flush = () => {
		timer = undefined;
		const now = performance.now();
		while (!frozen && queue.length && queue[0]!.at <= now) {
			const { data } = queue.shift()!;
			held -= data.length;
			w.sent += data.length;
			if (!dest.destroyed) dest.write(data);
		}
		if (held < BUFFER / 2) from.resume();
		if (!frozen && queue.length) timer = setTimeout(flush, Math.max(1, queue[0]!.at - now));
	};
	from.on("data", (chunk: Buffer) => {
		const now = performance.now();
		for (let at = 0; at < chunk.length; at += PIECE) {
			const data = chunk.subarray(at, at + PIECE);
			w.freeAt = Math.max(w.freeAt, now) + (w.rate ? data.length / (w.rate * 1.024) : 0);
			queue.push({ at: w.freeAt + delay, data });
		}
		held += chunk.length;
		if (held >= BUFFER) from.pause();
		timer ??= setTimeout(flush, 0);
	});
	from.on("end", () => {
		const last = () => (queue.length ? setTimeout(last, 20) : dest.end());
		last();
	});
	wake.add(flush);
	from.on("close", () => wake.delete(flush));
}

createServer(app => {
	const host = connect(to, "127.0.0.1");
	for (const s of [app, host]) {
		s.setNoDelay(true);
		s.on("error", () => {});
		open.add(s);
	}
	app.on("close", () => {
		open.delete(app);
		host.destroy();
	});
	host.on("close", () => {
		open.delete(host);
		app.destroy();
	});
	carry(app, host, way.up);
	carry(host, app, way.down);
}).listen(listen, "127.0.0.1");

Bun.serve({
	hostname: "127.0.0.1",
	port: control,
	fetch(req) {
		const url = new URL(req.url);
		if (req.method === "POST") {
			const num = (name: string, was: number) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : was);
			if (url.pathname === "/set") {
				way.up.rate = num("up", way.up.rate);
				way.down.rate = num("down", way.down.rate);
				delay = num("delay", delay);
			} else if (url.pathname === "/freeze") frozen = true;
			else if (url.pathname === "/cut") {
				for (const s of open) s.destroy();
				frozen = false;
				way.up.freeAt = way.down.freeAt = 0;
			} else return new Response("link: /set, /freeze or /cut\n", { status: 404 });
			for (const flush of wake) flush();
		}
		return Response.json({ up: way.up.rate, down: way.down.rate, delay, frozen, open: open.size / 2, sentUp: way.up.sent, sentDown: way.down.sent });
	},
});
console.log(`link: 127.0.0.1:${listen} → ${to}, ${way.up.rate} KB/s up, ${way.down.rate} KB/s down, ${delay} ms, control ${control}`);
