// Threads lab extension (run.sh installs it into the lab's omp): writes which thread each session starts and ends on
// (`start|end <agent> <main|worker n>`, into the lab's threads.log), and gives the model `lab_thread`, which says it and
// how many sessions there asked before, or ends the thread.
import { appendFileSync } from "node:fs";
import { isMainThread, threadId } from "node:worker_threads";

const LOG = "@LOG@";
const thread = isMainThread ? "main" : `worker ${threadId}`;

type Context = { agent?: { id: string } };
type Api = {
	zod: { object(shape: object): unknown; boolean(): { optional(): unknown } };
	on(event: string, fn: (event: unknown, ctx: Context) => void): void;
	registerTool(tool: object): void;
};

const asked = Symbol.for("teleflock-lab.asked");
const here = globalThis as { [asked]?: number };

export default function probe(pi: Api) {
	const say = (what: string) => (_event: unknown, ctx: Context) => appendFileSync(LOG, `${what} ${ctx.agent?.id ?? "?"} ${thread}\n`);
	pi.on("session_start", say("start"));
	pi.on("session_shutdown", say("end"));
	pi.registerTool({
		name: "lab_thread",
		label: "Thread",
		description: "Says which thread this session runs on. `end`: ends that worker thread.",
		parameters: pi.zod.object({ end: pi.zod.boolean().optional() }),
		async execute(_id: string, params: { end?: boolean }) {
			if (params.end && !isMainThread) {
				appendFileSync(LOG, `crash - ${thread}\n`);
				process.exit(1);
			}
			here[asked] = (here[asked] ?? 0) + 1;
			return { content: [{ type: "text", text: `${thread}: ${here[asked]}` }] };
		},
	});
}
