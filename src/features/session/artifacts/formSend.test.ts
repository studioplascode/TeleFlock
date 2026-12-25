import { describe, expect, test } from "bun:test";
import { type AgentView, core } from "@/core";
import { startAgentLifecycle } from "@/core/agentLifecycle";
import { composeFormAnswer, parseFormAnswer } from "@/core/formAnswer";
import { coreStore } from "@/core/store/store";
import { useOutbox } from "../composer/queue";
import { type AnswerRow, answerTexts, type FormTarget, type LocalSend, sendFormAnswer, sentForms, useLocalSends } from "./formSend";
import type { FormSubmission } from "./forms";
import { closeFullscreen, showFullscreen, useFullscreenDoc } from "./viewer";

const DOC = "presented/ideas-v1.html";
const row = (id: string, at: number, text: string, form = "ideas"): AnswerRow => ({ id, at, form, text });
const send = (text: string, at: number, before: string[] = [], form = "ideas"): LocalSend => ({ agentKey: "forge::docs", document: DOC, form, text, at, before });

describe("what a page's forms were sent (sentForms)", () => {
  test("another device's answers count from the session's rows, the newest one's time", () => {
    expect(sentForms([row("u1", 100, "A"), row("u2", 300, "B"), row("u3", 200, "C", "notes")], [])).toEqual(
      new Map([
        ["ideas", { at: 300, count: 2 }],
        ["notes", { at: 200, count: 1 }],
      ]),
    );
  });

  test("this device's send counts before its row lands, then once, at the time the user sent it", () => {
    const mine = send("A", 100);
    expect(sentForms([], [mine]).get("ideas")).toEqual({ at: 100, count: 1 });
    // one sent into a turn lands later: the mark keeps the time the user sent it
    expect(sentForms([row("u1", 5000, "A")], [mine]).get("ideas")).toEqual({ at: 100, count: 1 });
  });

  test("two answers sent before either lands are two until both land, the first landing for the first", () => {
    const first = send("A", 100);
    const second = send("A'", 200);
    expect(sentForms([], [first, second]).get("ideas")).toEqual({ at: 200, count: 2 });
    expect(sentForms([row("u1", 5000, "A")], [first, second]).get("ideas")).toEqual({ at: 200, count: 2 });
    expect(sentForms([row("u1", 5000, "A"), row("u2", 6000, "A'")], [first, second]).get("ideas")).toEqual({ at: 200, count: 2 });
    // the same answer twice: each takes a row of its own
    const again = send("A", 150);
    expect(sentForms([row("u1", 5000, "A")], [first, again]).get("ideas")).toEqual({ at: 150, count: 2 });
  });

  test("a row with the same text that was there when it went is someone else's", () => {
    const mine = send("A", 900, ["u1"]);
    expect(sentForms([row("u1", 100, "A")], [mine]).get("ideas")).toEqual({ at: 900, count: 2 });
  });
});

describe("Find in a form answer", () => {
  test("searches what its card shows, not the lines it carries for the agent", () => {
    const answer = parseFormAnswer(
      composeFormAnswer({
        document: DOC,
        title: "Pick ideas",
        version: 1,
        form: "ideas",
        presenter: "subagent",
        by: "docs",
        marks: "page",
        fields: [
          { name: "ideas", value: ["I21", "I33"], labels: new Map([["I21", "New issue comments"]]), changed: true },
          { name: "notes", value: "", changed: false },
          { name: "round", value: 2, hidden: true },
        ],
      }),
    );
    expect(answer && answerTexts(answer)).toEqual(["Pick ideas", "form “ideas” · presented by the subagent docs", "ideas", "I21", "New issue comments", "I33", "notes", "round", "2"]);
  });
});

describe("Revive & send", () => {
  const OLD = "forge::docs";
  const NEXT = "forge::docs-r1";
  const view = (key: string, over: Partial<AgentView> = {}): AgentView =>
    ({ id: key.split("::")[1], hostId: "forge", key, name: "docs", kind: "omp", column: "review", state: "idle", live: { streaming: false, thinking: false }, ...over }) as unknown as AgentView;

  test("the full-screen document and the page's marks follow the agent to its new key", async () => {
    startAgentLifecycle();
    const saved = coreStore.getState();
    const realHost = core.host;
    const parked = view(OLD, { column: "done", parked: { at: 0, sessionFile: "/s.jsonl" } as AgentView["parked"] });
    coreStore.setState({ agents: { ...saved.agents, [OLD]: parked }, status: { ...saved.status, forge: { phase: "online", since: 0, attempt: 0 } } });
    core.host = () => ({ call: () => Promise.resolve({} as never) });
    try {
      showFullscreen({ agentKey: OLD, kind: "local", name: DOC, as: "html", title: "Pick ideas" });
      const opened = useFullscreenDoc.getState().opened;
      const target: FormTarget = { agentKey: OLD, document: DOC, title: "Pick ideas", version: 1, presenter: "main" };
      const sub: FormSubmission = { index: 0, form: "ideas", fields: [], files: [], cut: [], clash: [], marks: "page" };
      expect(await sendFormAnswer(target, sub, "Form answer: …", { agent: parked, working: false })).toBe(true);
      // The host resumed it: the agent is back under a new key.
      coreStore.setState({ agents: { ...saved.agents, [NEXT]: view(NEXT) }, successors: { ...saved.successors, [OLD]: NEXT } });
      expect(useFullscreenDoc.getState()).toMatchObject({ doc: { agentKey: NEXT, name: DOC, title: "Pick ideas" }, opened });
      expect(useLocalSends.getState().list.at(-1)).toMatchObject({ agentKey: NEXT, document: DOC, form: "ideas" });
    } finally {
      core.host = realHost;
      closeFullscreen();
      useOutbox.setState({ byAgent: {} });
      coreStore.setState({ agents: saved.agents, successors: saved.successors, status: saved.status });
    }
  });
});
