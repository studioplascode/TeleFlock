import type { BtwHistory, BtwInjectParams, BtwParams, BtwStarted, BtwStatus, BtwThread, SessionEvent } from "@/core/gen";
import { apiError } from "../errors";
import type { AgentSim } from "./agent";
import type { Rng } from "./rng";

/*
 * Side questions (`agent.btw*`) on the demo host, as omp's `/btw`: one is answered at a time, an answer to
 * a request ends in a message for the agent (`<inject>`), and what is asked aside while the agent works
 * goes to its run's own conversation, which passes a request on by itself. studio-pc plays a tf-hostd
 * before 0.10.3: every side question is a `/btw`, and no message is sent for it.
 */

interface Turn {
  question: string;
  answer: string;
  status: BtwStatus;
  at: number;
}

/** One conversation (omp's BTW history topic). `stop` cancels the turn answering. */
interface Conversation {
  id: string;
  sessionId?: string;
  at: number;
  turns: Turn[];
  stop?: () => void;
  /** The run whose asides it answers (`runOf`), and those that wait for the answer before them. */
  run?: { since: number; queue: string[] };
}

/** When the turn that runs began; undefined while the agent rests. */
const runOf = (sim: AgentSim): number | undefined => (sim.agent.state === "working" ? (sim.agent.omp?.turnStartedAt ?? sim.agent.stateSince) : undefined);

export interface BtwDeps {
  /** false: a tf-hostd before 0.10.3. */
  supported(): boolean;
  now(): number;
  /** Runs `fn` after `ms`; the result cancels it. */
  after(ms: number, fn: () => void): () => void;
  rng(): Rng;
  session(agentId: string, ev: SessionEvent): void;
  /** Files of the agent's repository, to name in an answer. */
  files(agentId: string): readonly string[];
}

/** What reads as something to do, not only to answer. */
const REQUEST = /\b(tell|have|let|get) (it|the agent)\b|\b(add|fix|use|rename|remove|drop|change|make|skip|keep|move|also|instead|please)\b/i;

const words = (text: string): string => text.split(/\s+/).filter(Boolean).join(" ");
const draftOf = (answer: string): string | undefined => /<inject>([\s\S]*?)<\/inject>/.exec(answer)?.[1]?.trim() || undefined;

/** `question` as an instruction to the agent: "Can you tell it to keep the order?" → "Keep the order." */
function instruction(question: string): string {
  const what = question
    .replace(/^(please|can you|could you|should (it|the agent)|btw,?)\s+/i, "")
    .replace(/^(tell|have|let|get) (it|the agent) (to )?/i, "")
    .replace(/[?.!]+$/, "")
    .trim();
  return `${what.charAt(0).toUpperCase()}${what.slice(1)}.`;
}

export class DemoBtws {
  private readonly all = new Map<string, Conversation[]>();

  constructor(private readonly deps: BtwDeps) {}

  forget(agentId: string): void {
    this.all.delete(agentId);
  }

  /** This session's conversations, oldest first; the first look seeds the ones asked earlier in omp's TUI. */
  private of(sim: AgentSim): Conversation[] {
    const { id, omp } = sim.agent;
    let all = this.all.get(id);
    if (!all) {
      all = this.seed(id, omp?.sessionId);
      this.all.set(id, all);
    }
    return all.filter((b) => b.sessionId === omp?.sessionId);
  }

  private seed(id: string, sessionId: string | undefined): Conversation[] {
    const now = this.deps.now();
    // omp's ids are stable across reloads, so are these (dismissals are keyed by them).
    const answered = (key: string, at: number, ...turns: [question: string, answer: string][]): Conversation => ({
      id: `btw-${id}-${key}`,
      sessionId,
      at,
      turns: turns.map(([question, answer], i) => ({ question, answer, status: "complete", at: at + i * 60_000 })),
    });
    const all = [answered("terminal", now - 6 * 60_000, ["Which file does this change start from?", `\`${this.deps.files(id)[0] ?? "src"}\`: everything else in the diff follows from it.`])];
    // An answer that ends in a message for the agent, which nobody sent yet.
    if (id === "reconnect")
      all.push(
        answered("replay", now - 4 * 60_000, [
          "Does the replay cover a host that restarted meanwhile?",
          "Not quite: `reconnect.rs` replays from the last revision it saw, and a restarted host starts its revisions over. It would take the first patch for an old one and drop it.\n\n<inject>\nIn `reconnect.rs`, compare the host's **epoch** before replaying:\n\n- same epoch: replay from the last revision, as now\n- new epoch: ask for a snapshot instead\n\nAdd a test with a host that restarts while the link is down.\n</inject>",
        ]),
      );
    // The kanban session has a long side-question history (the card can collapse and dismiss them).
    if (id === "kanban") {
      const asked: [string, string][] = [
        ["How does dnd-kit pick the drop lane?", "It measures every droppable's rect and chooses the closest centre (`closestCenter`); `Lane.tsx` registers one droppable per lane."],
        ["Is the persisted order versioned?", "Yes: `persist.ts` writes `{ version: 2, lanes }` and migrates version 1 on load."],
        ["What does J/K move over?", "Cards in DOM order within the focused lane; `Shift` carries the card one lane instead of moving focus."],
        ["Why is `columns.test.ts` slow?", "It mounts the whole board for each case; a shared render per file would cut it from 4 s to under 1 s."],
        ["Can a card be in two lanes?", "No. A card's lane is derived from its agent state, so dropping it only requests a state change."],
        ["Which animation library is used for the flight?", "None: a WAAPI `animate()` on the card's FLIP delta, 220 ms, skipped under reduced motion."],
        ["Does keyboard move announce to screen readers?", "Yes, through the `aria-live` region in `BoardView.tsx`: \"Moved <title> to <lane>\"."],
        ["Where is the lane order stored?", '`localStorage` key `tf.board.lanes.<host>`, one entry per host:\n\n```json\n{ "version": 2, "lanes": { "running": ["forge::kanban", "forge::pool"], "review": ["forge::reconnect"] } }\n```'],
      ];
      asked.forEach((first, i) => {
        const more: [string, string][] = i % 3 === 0 ? [["And in the tests?", "`columns.test.ts` covers it with a fake host: two cases, one per lane."]] : [];
        all.unshift(answered(String(i), now - (5 + i) * 3_600_000, first, ...more));
      });
    }
    return all;
  }

  history(sim: AgentSim): BtwHistory {
    const threads: BtwThread[] = this.of(sim).map((b) => ({ btwId: b.id, at: b.at, turns: b.turns.map((t) => ({ ...t, sent: this.sent(sim, t) })) }));
    return { threads };
  }

  /** `BtwTurn.sent`: one of the user's messages since then says what the turn holds for the agent. */
  private sent(sim: AgentSim, t: Turn): boolean | undefined {
    const held = t.status === "complete" ? draftOf(t.answer) : t.status === "cancelled" ? t.question : undefined;
    if (held === undefined || !this.deps.supported()) return undefined;
    return sim.items.some((x) => x.kind === "user" && !x.synthetic && x.at >= t.at && words(x.text) === words(held));
  }

  /** `agent.btw`: `btwId` continues a conversation (omp's `f`), `aside` asks beside the turn that runs. */
  ask(sim: AgentSim, p: Partial<BtwParams>): BtwStarted {
    const question = (p.question ?? "").trim();
    if (!question) throw apiError("invalid_params", "empty question");
    const mine = this.of(sim);
    const answering = mine.find((b) => b.stop);
    const since = p.aside === true && this.deps.supported() ? runOf(sim) : undefined;
    if (since !== undefined && answering?.run) {
      answering.run.queue.push(question);
      return { btwId: answering.id, turn: answering.turns.length - 1, queued: true };
    }
    if (answering) throw apiError("busy", "a /btw question is still running; wait for it or cancel it");
    let b = since !== undefined ? mine.find((x) => x.run?.since === since) : p.btwId !== undefined ? mine.find((x) => x.id === p.btwId) : undefined;
    if (!b && p.btwId !== undefined) throw apiError("not_found", `no side conversation ${p.btwId}`);
    if (!b) {
      b = { id: `btw-${this.deps.rng().hex(6)}`, sessionId: sim.agent.omp?.sessionId, at: this.deps.now(), turns: [], ...(since !== undefined && { run: { since, queue: [] } }) };
      this.all.get(sim.agent.id)?.push(b);
    }
    this.answer(sim, b, question);
    return { btwId: b.id, turn: b.turns.length - 1 };
  }

  private reply(sim: AgentSim, b: Conversation, question: string): string {
    const before = b.turns.at(-1);
    const file = this.deps.files(sim.agent.id)[2] ?? "src";
    if (this.deps.supported() && REQUEST.test(question)) {
      const draft = `<inject>\n${instruction(question)} Start with \`${file}\`, and tell me if anything speaks against it.\n</inject>`;
      // An aside answers for the agent, the message for it first.
      return b.run ? `${draft}\n\nGot it, I'll take \`${file}\` on next.` : `That is one for the agent: it touches \`${file}\`, which it has open.\n\n${draft}`;
    }
    if (before) return `Following up on "${before.question}": same place — and the tests next to it cover that case too.`;
    return `Quick side answer (doesn't interrupt the main turn): ${question.endsWith("?") ? "yes — " : ""}the ${sim.agent.repo ?? "repo"} keeps that in \`${file}\`, and nothing in the current change touches it.`;
  }

  /** Streams the next turn of `b`. */
  private answer(sim: AgentSim, b: Conversation, question: string): void {
    const text = this.reply(sim, b, question);
    const entry: Turn = { question, answer: "", status: "running", at: this.deps.now() };
    const turn = b.turns.push(entry) - 1;
    this.deps.session(sim.agent.id, { k: "btw", btwId: b.id, turn, question, text: "", done: false });
    let steered = false;
    const step = () => {
      const chunk = text.slice(entry.answer.length, entry.answer.length + 12 + this.deps.rng().int(0, 10));
      entry.answer += chunk;
      const done = entry.answer.length >= text.length;
      if (done) {
        entry.status = "complete";
        b.stop = undefined;
      } else b.stop = this.deps.after(90, step);
      this.deps.session(sim.agent.id, { k: "btw", btwId: b.id, turn, text: chunk, done });
      // omp steers the agent with what an aside drafts as soon as that is written.
      const draft = b.run && !steered ? draftOf(entry.answer) : undefined;
      if (draft) {
        steered = true;
        this.toAgent(sim, draft, true);
      }
      if (done && b.run) this.nextAside(sim, b, b.run);
    };
    b.stop = this.deps.after(400, step);
  }

  /** One aside is answered after the other; once the run is over those left go to the agent as they are. */
  private nextAside(sim: AgentSim, b: Conversation, run: NonNullable<Conversation["run"]>): void {
    const next = run.queue.shift();
    if (next === undefined) return;
    if (runOf(sim) === run.since) this.answer(sim, b, next);
    else for (const question of [next, ...run.queue.splice(0)]) this.toAgent(sim, question, false);
  }

  private toAgent(sim: AgentSim, text: string, fromBtw: boolean): void {
    if (fromBtw) sim.fromBtw.add(text);
    if (sim.busy) sim.steer(text);
    else sim.startTurn(text);
  }

  /** `agent.btwInject`: what the newest answer of a conversation drafted goes to the agent, once. */
  inject(sim: AgentSim, p: Partial<BtwInjectParams>): Record<string, never> {
    if (!this.deps.supported()) throw apiError("unknown_method", "unknown method `agent.btwInject`");
    const b = this.of(sim).find((x) => x.id === p.btwId);
    if (!b) throw apiError("not_found", `no side conversation ${String(p.btwId)}`);
    const t = b.turns.at(-1);
    if (!t || p.turn !== b.turns.length - 1) throw apiError("conflict", "only the newest answer of a side question can be sent to the agent");
    if (t.status !== "complete") throw apiError("conflict", "the side question has no complete answer");
    const draft = draftOf(t.answer);
    if (!draft) throw apiError("not_found", "the answer has no message for the agent");
    if (!this.sent(sim, t) && !sim.queueSteer.includes(draft)) this.toAgent(sim, draft, true);
    return {};
  }

  cancel(sim: AgentSim, btwId: string): Record<string, never> {
    const b = this.of(sim).find((x) => x.id === btwId && x.stop);
    if (!b?.stop) throw apiError("not_found", `no running btw ${btwId}`);
    b.stop();
    b.stop = undefined;
    const turn = b.turns.length - 1;
    const t = b.turns[turn];
    if (t) t.status = "cancelled";
    this.deps.session(sim.agent.id, { k: "btw", btwId: b.id, turn, text: "\n\n⚠ cancelled", done: true });
    const next = b.run?.queue.shift();
    if (next !== undefined) this.answer(sim, b, next);
    return {};
  }
}
