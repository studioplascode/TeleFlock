// omp 19.7.0 lab: an extension command whose handler opens omp's searchable picker
// (`ctx.ui.searchSelect`, omp ≥ 19.6.1) over a fake source of three "pull requests" in two pages,
// and writes what it got to $TF_PICK_OUT.
import fs from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function picker(pi: ExtensionAPI): void {
	pi.registerCommand("tf-pick", {
		description: "omp 19.7.0 lab: a searchable picker",
		handler: async (_args, ctx) => {
			const all = [1, 2, 3].map(n => ({ label: `#${n} Lab PR ${n}`, description: `lab-${n}`, value: { number: n } }));
			const ui = ctx.ui as typeof ctx.ui & { searchSelect?: (title: string, source: unknown) => Promise<unknown> };
			const picked = await ui.searchSelect?.("Pick a lab PR", {
				noun: "lab PRs",
				search: async (query: string, cursor: string | undefined) => {
					const hits = all.filter(i => i.label.toLowerCase().includes(query.toLowerCase()));
					return cursor ? { items: hits.slice(2) } : { items: hits.slice(0, 2), ...(hits.length > 2 ? { next: "p2" } : {}) };
				},
			});
			fs.writeFileSync(process.env.TF_PICK_OUT ?? "/dev/null", JSON.stringify({ hasSearchSelect: typeof ui.searchSelect, picked: picked ?? null }));
		},
	});
}
