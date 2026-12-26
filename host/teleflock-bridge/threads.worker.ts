// A subagent worker of omp's as far as the bridge sees it (threads.test.ts): a thread with a `globalThis` and an agent
// registry of its own, in which omp loads the extension into the subagent sessions that live there. The test has it do
// things by message (`{seq, op, p}`) and gets what came of them.
import teleflockBridge from "./teleflock-bridge";

type Json = Record<string, unknown>;
type Handler = (event: Json, ctx: object) => unknown;
interface Tool {
	execute(...args: unknown[]): Promise<unknown>;
}

declare const self: { onmessage: ((e: { data: { seq: number; op: string; p: Json } }) => void) | null; postMessage(v: unknown): void };

/** What a fake session shows of what was done with it. */
interface FakeSession {
	/** In order. */
	did: string[];
	model: Json;
	thinkingLevel: string;
	sessionManager: object;
	restoreInterruptedTurn(): Promise<boolean>;
}

/** One copy of the extension in a session. */
interface Copy {
	handlers: Map<string, Handler[]>;
	tools: Map<string, Tool>;
}

interface Agent {
	session: FakeSession;
	copies: Copy[];
	ctx: Json;
	/** Who listens on the bus of its own subagents. */
	bus: Array<[channel: string, fn: (data: unknown) => void]>;
}

const refs = new Map<string, Json>();
const registry = { get: (id: string) => refs.get(id), list: () => [...refs.values()], onChange: () => () => {} };
const agents = new Map<string, Agent>();
const calls = new Map<string, AbortController>();

const limitError = { role: "assistant", content: [], provider: "mocklab", model: "mock-1", stopReason: "error", errorMessage: "429 You have hit your usage limit. Try again in 2 minutes.", errorStatus: 429, timestamp: 2_000 };
const refusal = { role: "assistant", content: [], provider: "mocklab", model: "mock-1", stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "refused", timestamp: 3_000 };

/** A fake AgentSession: `ended` says how its last turn did. */
function fakeSession(id: string, ended: unknown): FakeSession {
	const refused = ended === "refused";
	const messages: unknown[] = [{ role: "user", content: "explore", timestamp: 1 }, ...(ended === "limit" ? [limitError] : [])];
	const s = {
		isStreaming: false,
		isRetrying: false,
		did: [] as string[],
		model: { provider: "mocklab", id: "mock-1", name: "Lab Mock" } as Json,
		thinkingLevel: "low",
		settings: {},
		agent: { state: { messages } },
		sessionManager: {
			getSessionId: () => `sid-${id}`,
			getSessionFile: () => `/tmp/${id}.jsonl`,
			getEntries: () => [{ type: "session_init", id: "i1", task: "explore the repo", tools: ["yield"] }],
		},
		subscribe: () => () => {},
		async waitForIdle() {},
		async retry() {
			s.did.push("retry");
			messages.splice(1, 1, { role: "assistant", content: [], stopReason: "stop" });
			return true;
		},
		async restoreInterruptedTurn() {
			s.did.push("restore");
			return false; // omp leaves a terminal failure alone
		},
		getLastAssistantMessage: () => (refused ? refusal : messages.at(-1)),
		resumeAfterAskReanswer() {
			s.did.push(`went on as ${String(s.model.id)}:${s.thinkingLevel}`);
		},
		async setModel(model: Json) {
			s.model = model;
		},
		setThinkingLevel(level: string) {
			s.thinkingLevel = level;
		},
		listCurrentProviderOAuthAccounts: async () => ({ provider: "mocklab", accounts: [{ credentialId: 5, label: "team@example.test" }] }),
		pinCurrentProviderOAuthAccount(credential: number) {
			s.did.push(`pin ${credential}`);
			return true;
		},
		async registerNamedSecret(name: string, value: string) {
			s.did.push(`secret ${name}=${value}`);
			return { placeholder: `<${name} of ${id}>` };
		},
	};
	return s;
}

/** omp's `pi.zod`, as far as the tools' parameters go: every builder chains. */
const chain = (): unknown => new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : () => chain()) });

const agent = (p: Json) => agents.get(String(p.id))!;
const fire = (p: Json, name: string, event: Json) => agent(p).copies.flatMap(c => (c.handlers.get(name) ?? []).map(fn => fn(event, agent(p).ctx)));

const does: Record<string, (p: Json) => unknown> = {
	/** omp starts (or revives) subagent `id` here, `copies` of the extension loaded into its session. */
	async start(p) {
		const id = String(p.id);
		const session = fakeSession(id, p.ended);
		const ctx: Json = {
			cwd: "/w",
			sessionManager: session.sessionManager,
			agent: { kind: "sub", id, name: "explore", depth: 1, parentId: p.parentId ?? "Main" },
			models: { resolve: (spec: string) => ({ provider: spec.split("/")[0], id: spec.split("/")[1], name: `Model ${spec}` }) },
		};
		refs.set(id, { id, kind: "sub", parentId: p.parentId ?? "Main", status: "idle", session, sessionFile: `/tmp/${id}.jsonl` });
		const bus: Agent["bus"] = [];
		const copies = Array.from({ length: Number(p.copies ?? 1) }, (): Copy => ({ handlers: new Map(), tools: new Map() }));
		agents.set(id, { session, copies, ctx, bus });
		for (const copy of copies) {
			const pi = {
				pi: { VERSION: "19.8.14", AgentRegistry: class { static global() { return registry; } }, extractSessionInit: (entries: Json[]) => entries.find(e => e.type === "session_init") ?? null, runSubagentFollowUpTurn() {}, formatTaskResultSummary: () => "", persistedAgentDefinition: () => ({}), AsyncJobError: Error },
				extension: { handlers: copy.handlers },
				zod: chain(),
				logger: { debug() {} },
				events: { on: (channel: string, fn: (data: unknown) => void) => (bus.push([channel, fn]), () => {}), emit() {} },
				on: (name: string, fn: Handler) => copy.handlers.set(name, [...(copy.handlers.get(name) ?? []), fn]),
				registerTool: (t: Tool & { name: string }) => copy.tools.set(t.name, t),
				registerCommand() {},
				sendMessage: (m: Json) => session.did.push(`note ${String(m.content).slice(0, 30)}`),
			};
			await teleflockBridge(pi as never);
		}
		fire(p, "session_start", { type: "session_start" });
	},
	/** omp parks or ends it. */
	end(p) {
		fire(p, "session_shutdown", { type: "session_shutdown" });
		agents.delete(String(p.id));
		refs.delete(String(p.id));
	},
	fire: p => void fire(p, String(p.name), { type: p.name, ...(p.event as Json) }),
	/** The model request of `messages`: what omp sends, and whether a `context` handler had omp copy it. */
	request(p) {
		const [handler] = agent(p).copies[0]!.handlers.get("context") ?? [];
		const next = handler?.({ type: "context", messages: p.messages }, agent(p).ctx) as Json | undefined;
		return { copied: handler !== undefined, sent: next?.messages ?? p.messages };
	},
	/** One frame on the bus of its own subagents, which every copy in its session hears. */
	bus: p => {
		for (const [channel, fn] of agent(p).bus) if (channel === p.channel) fn(p.data);
	},
	tool(p) {
		const ac = new AbortController();
		calls.set(String(p.call), ac);
		return agent(p).copies[0]!.tools.get(String(p.tool))!.execute("c1", p.params, ac.signal, undefined, agent(p).ctx);
	},
	abort: p => calls.get(String(p.call))?.abort(),
	/** omp's follow-up turn of a session that lives here goes on through this. */
	restore: p => agent(p).session.restoreInterruptedTurn(),
	did: p => [...agent(p).session.did, `${String(agent(p).session.model.id)}:${agent(p).session.thinkingLevel}`],
	/** Who has the owner's place in this thread. */
	owners: () => Object.keys((globalThis as Record<symbol, { owners: object } | undefined>)[Symbol.for("teleflock.bridge")]?.owners ?? {}).length,
};

self.onmessage = async ({ data: { seq, op, p } }) => {
	try {
		self.postMessage({ seq, value: await does[op]!(p) });
	} catch (err) {
		self.postMessage({ seq, error: err instanceof Error ? err.message : String(err) });
	}
};
