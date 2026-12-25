#!/usr/bin/env bun
/**
 * Release gate: an agent's update may not restyle the whole page.
 *
 * 0.10.0 and 0.10.1 shipped a CSS rule the browser had to test against <body> on every change (`body:has(…)`): each update
 * of any agent styled everything again, and with dozens of agents the app could hardly be typed in. No other test sees such
 * a defect: the page looks right and is only slow.
 *
 * Opens a production build with `?demo` (about 45 simulated agents; no herdr, omp or tf-hostd) in headless Chromium and
 * records the style passes while the agents work, on the board and then in the open session of one of them. Fails when a
 * pass goes through more than half of the page's elements. Elements, not milliseconds (`Page.updates` in
 * scripts/lab/stall/page.ts), so a loaded machine gives the same answer.
 *
 * Usage: bun scripts/ci/restyles.ts [DIR]     DIR: the built frontend (default <repo>/dist)
 * Exit 0 when it holds, 2 when it doesn't, 1 when it could not be checked (no Chromium: set CHROME, or
 * `bunx playwright install chromium`). scripts/release.sh runs it on the frontend it builds and stops on anything but 0
 * (docs/build.md §11.2).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "../lab/stall/page.ts";

/** How long the agents are watched in each view. */
const WATCH_MS = 10_000;
/** How long the page may take to get there: a release builds tf-hostd at the same time. */
const PATIENCE_S = 120;

const repo = path.resolve(import.meta.dir, "../..");
const dist = path.resolve(process.argv[2] ?? `${repo}/dist`);
if (!existsSync(`${dist}/index.html`)) {
	console.error(`restyles: no built frontend in ${dist} (bun run build)`);
	process.exit(1);
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req) {
		// Normalized as an absolute path, so it cannot leave the folder.
		const file = Bun.file(path.join(dist, path.normalize(decodeURIComponent(new URL(req.url).pathname)).replace(/\/$/, "/index.html")));
		return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
	},
});
const lab = `restyles-${process.pid}`;
const labTool = (tool: "run" | "stop", ...args: string[]) => Bun.spawnSync([`${repo}/scripts/lab/${tool}`, lab, ...args], { stdout: "ignore", stderr: "ignore" });

/** Whether every view held. */
async function watch(): Promise<boolean> {
	labTool("run", "--", "true"); // makes the lab's directories
	const { page, stop } = await chromium(repo, lab, `/tmp/tf-lab-${lab}`);
	try {
		const view = async (name: string, hash: string, ready: string): Promise<boolean> => {
			await page.eval(`(location.hash = ${JSON.stringify(hash)}, true)`);
			await page.until(ready, PATIENCE_S, `the demo's ${name}`);
			const { elements, passes, widest, wrong } = await page.updates(WATCH_MS);
			console.log(`${wrong ? "FAIL" : "ok  "} ${name.padEnd(8)} ${wrong ?? `${passes} style passes, the widest through ${widest} of ${elements} elements`}`);
			return !wrong;
		};
		await page.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/?demo` });
		const board = await view("board", "#/board", "document.querySelectorAll('[data-agent-key]').length >= 30");
		// forge is the demo's host that is always online.
		const agent = await page.eval<string>(`document.querySelector('section[aria-label^="Running"] [data-agent-key^="forge::"]').dataset.agentKey`);
		const session = await view("session", `#/agent/${agent.replace("::", "/")}`, "document.querySelector('[data-composer]') && document.querySelectorAll('[data-row-id]').length >= 3");
		if (page.errors.length > 0) console.log(`page errors: ${[...new Set(page.errors)].slice(0, 5).join(" | ")}`);
		return board && session;
	} finally {
		stop();
	}
}

let held: boolean | null = null;
try {
	held = await watch();
} catch (e) {
	console.error(`restyles: not checked: ${e instanceof Error ? e.message : String(e)}`);
} finally {
	server.stop(true);
	labTool("stop", "--purge");
}
if (held === false)
	console.error(
		"restyles: something that changes with every agent update is tested against, or set on, an element that holds much of the page: a `:has()` on body or html, or a class, attribute or custom property there (src/design/README.md \"What a rule may look at\"). DevTools → Performance with Selector stats names the rule.",
	);
process.exit(held === null ? 1 : held ? 0 : 2);
