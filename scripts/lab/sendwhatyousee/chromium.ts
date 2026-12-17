/**
 * A preview tab kept to its tunnel's origin (architecture §6.37), against real headless Chromium in
 * the lab, driven by the TeleFlock Browser panel's own controller as the app drives it
 * (`BrowserController.openPreview`): a dev server answering `302 Location: https://example.com/…`
 * and a page whose script sets `location.href` there both leave the tab where it was, the bar names
 * `https://example.com`, and Open in a new tab opens the address as a tab of the user's.
 */
import type { BrowserStatus } from "../../../src/core/gen";
import { coreStore } from "../../../src/core/store/store";
import { BrowserController } from "../../../src/features/browser/controller";
import { observeBrowser } from "../../../src/features/browser/observe";

export interface GuardRun {
	lab: string;
	repo: string;
	chrome: string;
	/** A profile folder of the lab's own. */
	profile: string;
	/** The preview tunnel's address (`http://127.0.0.1:<local port>/`). */
	tunnelUrl: string;
	check(what: string, ok: boolean, detail?: unknown): void;
	say(line: string): void;
}

async function until<T>(what: string, ms: number, probe: () => T | undefined): Promise<T> {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
		const v = probe();
		if (v !== undefined) return v;
	}
	throw new Error(`${what} within ${ms / 1000}s`);
}

export async function guardCheck(o: GuardRun): Promise<void> {
	const chrome = Bun.spawn([`${o.repo}/scripts/lab/run`, o.lab, "--", o.chrome, "--headless=new", "--no-sandbox", "--remote-debugging-port=0", `--user-data-dir=${o.profile}`, "about:blank"], {
		stdout: "ignore",
		stderr: "pipe",
	});
	try {
		let text = "";
		const reader = chrome.stderr.getReader();
		void (async () => {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return;
				text += new TextDecoder().decode(value);
			}
		})();
		const wsUrl = await until("Chromium's DevTools address", 30_000, () => text.match(/DevTools listening on (ws:\/\/\S+)/)?.[1]);
		o.say(`Chromium ${wsUrl}`);
		const ctl = new BrowserController();
		// The panel's surface keeps the connection open; an observer stands in for it.
		const off = observeBrowser({ event: () => {} });
		const status: BrowserStatus = { state: "running", headed: false, wsUrl, profileDir: o.profile, cap: 1, shareTabs: true, attachments: [], requests: [], tabs: [] };
		coreStore.setState({ browser: status });
		try {
			await until("the panel's connection", 15_000, () => (ctl.state.phase === "open" ? true : undefined));
			const origin = new URL(o.tunnelUrl).origin;

			// The dev server answers 302 to another site: the redirect never leaves; the tab stays blank.
			o.check("the preview opens as a tab kept to the tunnel's origin", await ctl.openPreview(`${o.tunnelUrl}redirect`));
			const tab = ctl.state.tabs.active ?? "";
			const redirected = await until("the refused redirect", 10_000, () => ctl.state.leftPreview[tab]);
			await Bun.sleep(500);
			const atRedirect = ctl.state.tabs.byId[tab]?.url ?? "";
			o.check("a 302 to https://example.com is refused before it leaves: the bar names its origin, the tab stays", redirected.origin === "https://example.com" && redirected.url === "https://example.com/redirected" && !atRedirect.startsWith("https://example.com"), { redirected, tab: atRedirect });

			// A page of the tunnel that sets `location.href` to another site: the tab stays on that page.
			o.check("the preview goes on within the tunnel's origin", await ctl.openPreview(`${o.tunnelUrl}away`, tab));
			const away = await until("the refused script navigation", 10_000, () => (ctl.state.leftPreview[tab]?.url === "https://example.com/away" ? ctl.state.leftPreview[tab] : undefined));
			await Bun.sleep(500);
			const atAway = ctl.state.tabs.byId[tab]?.url ?? "";
			o.check("a script setting location.href to https://example.com is refused: the tab stays on the tunnel's page", away.origin === "https://example.com" && atAway === `${o.tunnelUrl}away` && new URL(atAway).origin === origin, { away, tab: atAway });

			// The bar's Open in a new tab: the address opens as a tab of the user's like any other.
			ctl.dismissLeftPreview(tab);
			await ctl.newTab(away.url);
			const opened = await until("the new tab", 10_000, () => {
				const id = ctl.state.tabs.active;
				return id && id !== tab && ctl.state.tabs.byId[id]?.url.startsWith("https://example.com/") ? ctl.state.tabs.byId[id] : undefined;
			});
			o.check("Open in a new tab opens it as a tab of the user's, and the preview tab is still the tunnel's", opened.url === "https://example.com/away" && ctl.state.tabs.byId[tab]?.url === `${o.tunnelUrl}away`, { opened: opened.url, preview: ctl.state.tabs.byId[tab]?.url });
		} finally {
			off();
			coreStore.setState({ browser: null });
		}
	} finally {
		chrome.kill();
		await chrome.exited;
	}
}
