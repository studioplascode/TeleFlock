// Bridge 2.10.0's omp 19.4.9 – 19.7.0 matching: precise mode, searchable selectors, permission
// selects and sessions on an omp model preset.
import { describe, expect, test } from "bun:test";
import {
	DialogHub,
	preciseMode,
	raceOmpDialog,
	raceSearchSelect,
	readRoleModels,
	type RoleSettings,
	type RoleStore,
	runGuestSearchSelect,
	selectDraft,
} from "./teleflock-bridge";

type Json = Record<string, unknown>;

function hubWithFrames() {
	const frames: Json[] = [];
	let id = 0;
	const hub = new DialogHub(
		() => ++id,
		f => frames.push(f),
	);
	const requests = () => frames.filter(f => f.t === "ui-request").map(f => f.request as Json & { reqId: number });
	return { hub, requests };
}
/** Lets the flow run until hostd has `n` requests (it awaits the source's pages between them:
 *  promise jobs only, no timers). */
async function requested(requests: () => unknown[], n: number): Promise<void> {
	for (let i = 0; i < 50 && requests().length < n; i++) await Promise.resolve();
	expect(requests().length).toBe(n);
}

describe("precise mode (omp ≥ 19.6)", () => {
	const change = (mode: string) => ({ type: "mode_change", mode });
	test("on while the branch's latest mode change entered it", () => {
		expect(preciseMode([])).toBe(false);
		expect(preciseMode([change("precise"), { type: "message" }])).toBe(true);
		expect(preciseMode([change("precise"), change("none")])).toBe(false);
		expect(preciseMode([change("precise"), change("none"), change("plan")])).toBe(false);
		expect(preciseMode([change("plan"), change("none"), change("precise"), { type: "custom" }])).toBe(true);
	});
});

describe("searchable selectors (ctx.ui.searchSelect, omp ≥ 19.6.1)", () => {
	type Item = { label: string; description?: string; value: unknown };
	const pr = (n: number): Item => ({ label: `#${n} Fix ${n}`, description: `by dev${n}`, value: { number: n } });
	function source() {
		const queries: Array<[string, string | undefined]> = [];
		return {
			queries,
			noun: "open pull requests",
			placeholder: "Search pull requests by title",
			minQueryLength: 2,
			async search(query: string, cursor: string | undefined): Promise<{ items: Item[]; next?: string }> {
				queries.push([query, cursor]);
				if (query === "") return cursor ? { items: [pr(3)] } : { items: [pr(1), pr(2)], next: "p2" };
				if (query === "boom") throw new Error("API down");
				return query === "auth" ? { items: [pr(7)] } : { items: [] };
			},
			direct: (query: string): Item[] => (/^#?\d+$/.test(query) ? [{ label: query, value: { number: Number(query.replace("#", "")) } }] : []),
		};
	}

	test("omp's fallback as hostd dialogs: pages, a search, and the picked item's own value", async () => {
		const { hub, requests } = hubWithFrames();
		const src = source();
		const done = runGuestSearchSelect(hub, "Open pull requests in o/r", src, new AbortController().signal);
		await requested(requests, 1);
		expect(requests()[0]).toEqual({
			kind: "select",
			title: "Open pull requests in o/r",
			options: [{ label: "#1 Fix 1", description: "by dev1" }, { label: "#2 Fix 2", description: "by dev2" }, "Load more…", "Search open pull requests…"],
			reqId: 1,
		});
		hub.answer(1, "Load more…");
		await requested(requests, 2);
		expect((requests()[1]!.options as unknown[]).length).toBe(4); // three items and Search, no more pages
		hub.answer(2, "Search open pull requests…");
		await requested(requests, 3);
		expect(requests()[2]).toMatchObject({ kind: "editor", title: "Search pull requests by title" });
		hub.answer(3, "zz-nothing");
		await requested(requests, 4);
		// No match: the list before, saying so.
		expect(requests()[3]).toMatchObject({ title: 'Open pull requests in o/r\nNo open pull requests matching "zz-nothing"' });
		hub.answer(4, "Search open pull requests…");
		await requested(requests, 5);
		hub.answer(5, "auth");
		await requested(requests, 6);
		expect(requests()[5]).toMatchObject({ title: 'Open pull requests in o/r matching "auth"', options: [{ label: "#7 Fix 7" }, "Search open pull requests…"] });
		hub.answer(6, "#7 Fix 7");
		expect(await done).toMatchObject({ value: { number: 7 } });
		expect(src.queries).toEqual([["", undefined], ["", "p2"], ["zz-nothing", undefined], ["auth", undefined]]);
	});

	test("a number the source resolves directly is taken at once; a dismissed selector picks nothing", async () => {
		const a = hubWithFrames();
		const direct = runGuestSearchSelect(a.hub, "PRs", source(), new AbortController().signal);
		await requested(a.requests, 1);
		a.hub.answer(1, "Search open pull requests…");
		await requested(a.requests, 2);
		a.hub.answer(2, "#42");
		expect(await direct).toMatchObject({ value: { number: 42 } });

		const b = hubWithFrames();
		const dismissed = runGuestSearchSelect(b.hub, "PRs", source(), new AbortController().signal);
		await requested(b.requests, 1);
		b.hub.answer(1, undefined);
		expect(await dismissed).toMatchObject({ value: undefined });
	});

	test("races omp's selector: hostd's pick wins and closes omp's; a failed first page leaves it to omp", async () => {
		const { hub, requests } = hubWithFrames();
		let localSignal: AbortSignal | undefined;
		const local = (s: AbortSignal) => {
			localSignal = s;
			const { promise, resolve } = Promise.withResolvers<undefined>();
			s.addEventListener("abort", () => resolve(undefined));
			return promise;
		};
		const raced = raceSearchSelect(hub, "PRs", source(), undefined, local);
		await requested(requests, 1);
		hub.answer(1, "#2 Fix 2");
		expect(await raced).toEqual({ number: 2 });
		expect(localSignal?.aborted).toBe(true);

		const failing = { search: async () => Promise.reject(new Error("no gh")) };
		const lone = raceSearchSelect(new DialogHub(() => 1, () => {}), "PRs", failing, undefined, async () => ({ number: 9 }));
		expect(await lone).toEqual({ number: 9 });
	});
});

describe("permission selects carry omp's collab approval", () => {
	test("a select opened with the approval option, and omp's collab-aware permission selects", () => {
		expect(selectDraft("Allow?", ["Yes", "No"], { approval: true })).toMatchObject({ approval: true });
		expect(selectDraft("Pick", ["A"], undefined)).not.toHaveProperty("approval");
		const { hub, requests } = hubWithFrames();
		const policy = { waiting: () => true, commanding: () => false, unattended: () => false };
		const original = function (this: unknown) {
			return new Promise(() => {});
		};
		void raceOmpDialog(hub, "showCollabAwareSelector", original, {}, ["Send the report?", ["Yes", "No", "Show full report"], undefined, { kind: "permission" }], policy);
		// A hook selector's permission kind is omp's confirmation default: it stays a confirmation.
		void raceOmpDialog(hub, "showHookSelector", original, {}, ["Exit plan mode?", ["Yes", "No"], undefined, { kind: "permission", confirm: true }], policy);
		expect(requests().map(r => r.approval)).toEqual([true, undefined]);
	});
});

describe("a session on an omp model preset (omp ≥ 19.6.1)", () => {
	function presetSettings(runtime: Json) {
		const config: Record<string, string> = { default: "a/g", smol: "a/s", plan: "a/p" };
		const preset: Record<string, string | null> = { default: "p/d:low", plan: null, task: "p/t" };
		const effective = (role: string): string | undefined => {
			if (typeof runtime[role] === "string") return runtime[role] as string;
			if (Object.hasOwn(preset, role)) return preset[role] ?? undefined;
			return config[role];
		};
		const store: RoleStore = {
			getModelRole: effective,
			getModelRoles: () => Object.fromEntries(["default", "smol", "plan", "task"].flatMap(r => (effective(r) ? [[r, effective(r)!]] : []))),
			// omp reports the preset's roles as `runtime`, like the runtime layer's own.
			getModelRoleProvenance: role => (typeof runtime[role] === "string" || Object.hasOwn(preset, role) ? "runtime" : config[role] ? "global" : "default"),
			getGlobalModelRole: role => config[role],
			getProjectModelRole: () => undefined,
			getGlobalSettings: () => ({ modelRoles: config, modelPresets: { cheap: { modelRoles: preset } } }),
			getProjectSettings: () => ({}),
			getConfigFiles: () => [],
			reloadFromDisk: async () => {},
			sessionModelPreset: { preset: "cheap" },
			getOwnedModelPreset: name => (name === "cheap" ? { entry: { modelRoles: preset } } : undefined),
			ownOverrideValue: () => (Object.keys(runtime).length ? runtime : undefined),
		};
		const handle = { get: () => store.getModelRoles(), override: () => {}, clearOverride: () => {} };
		return { store: () => store, roles: handle, chains: { ...handle, get: () => ({}) } } as unknown as RoleSettings;
	}

	test("the preset's roles are the host's side; only the runtime layer's own roles are the session's", () => {
		const bare = readRoleModels(presetSettings({}));
		expect(bare.preset).toBe("cheap");
		expect(bare.session).toEqual({});
		// `plan: null` unsets the config's plan role for sessions on the preset.
		expect(bare.host).toEqual({ default: "p/d:low", smol: "a/s", task: "p/t" });
		const own = readRoleModels(presetSettings({ task: "o/t:high" }));
		expect(own.session).toEqual({ task: "o/t:high" });
		expect(own.host.task).toBe("p/t");
	});
});
