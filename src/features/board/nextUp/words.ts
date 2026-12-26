import { forgeWords, prForge } from "@/core/forge";
import { excerpt, GROUP_ROWS, groupSendLabel, whereLine, writer } from "@/features/prFeedback/model";
import { countWords, forgeWords as setWords, mergeKind, mergeWords } from "@/features/pulls/model";
import { adviceLine } from "@/features/pulls/request";
import { endedWords, ticketActions } from "@/features/session/resume/words";
import { ACTIONS } from "@/features/shell/vocab";
import { restingLine } from "../recap";
import { localStep } from "../shipMemo";
import { shippedWords } from "../worktreePr";
import type { Entry } from "./entries";

/* What Next up says about an entry (pure, tested in `entries.test.ts`): the fact that decides, a line from the agent, the button. */

const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** "#34", "!23" */
function ref(e: Entry): string {
  return e.pr ? forgeWords(prForge(e.pr)).ref(e.pr.number) : "";
}

/** The pull requests of the set that waits longest: "3 pull requests", "#101". */
function setOf({ sets: [set] }: Entry): string {
  if (!set) return "";
  const words = setWords(set.forge);
  const open = set.numbers.length - (set.ended ?? 0);
  return set.numbers.length === 1 ? `${words.sigil}${set.numbers[0]}` : countWords(words, open);
}

/** The fact that decides what to do: the card's headline. A question comes without its quotes. */
export function factOf(e: Entry): string {
  const { agent: a, pr } = e;
  const base = pr?.baseRef ?? "its base";
  switch (e.left) {
    case "merge":
      return pr?.checks?.passed ? `${ref(e)} is green and merges cleanly` : `${ref(e)} merges cleanly`;
    case "question":
      return a.replies?.ask.question ?? "";
    case "cutOff":
      if (a.parked?.ended) return `Ended: ${a.parked.ended.reason}`;
      if (!a.autoResume) return "Its last turn failed or was stopped";
      return a.autoResume.kind === "restart" ? "Cut off in the middle of its turn" : "Stopped, and won't resume by itself";
    case "checks":
      return `${many(pr?.checks?.failed ?? 0, "check")} failed on ${ref(e)}`;
    case "comments": {
      const items = e.comments?.items ?? [];
      return `${many(items.length, "comment")} on ${whereLine(items)} ${items.length === 1 ? "waits" : "wait"} to be sent`;
    }
    case "conflicts":
      return pr?.mergeState === "BEHIND" ? `${ref(e)} is behind ${base}` : `${ref(e)} conflicts with ${base}`;
    case "pulls": {
      const by = e.sets[0]?.request?.author;
      return `${setOf(e)}${by ? ` by @${by}` : ""} to review`;
    }
    case "commit":
      return `${many(e.dirty, "file")} not committed yet`;
    case "push":
      return `${many(e.ahead, "commit")} not pushed yet`;
    case "shipped":
      return e.shipped ? shippedWords(e.shipped) : "";
    case "review":
      return pr ? `${ref(e)}: ${mergeWords(mergeKind(pr), prForge(pr))}` : `${many(a.diff?.files ?? 0, "file")} changed`;
    case "read":
      return a.title || "Finished";
  }
}

/** The same in a few words, beside the others and in a short window. */
export function briefOf(e: Entry): string {
  const { agent: a } = e;
  switch (e.left) {
    case "merge":
      return e.pr?.checks?.passed ? `${ref(e)} is green` : `${ref(e)} merges cleanly`;
    case "question":
      return `asks: ${a.replies?.ask.question ?? ""}`;
    case "cutOff":
      return `cut off · ${buttonOf(e)}`;
    case "checks":
      return `${ref(e)}: ${many(e.pr?.checks?.failed ?? 0, "check")} failed`;
    case "comments":
      return `${many(e.comments?.items.length ?? 0, "comment")} to send`;
    case "conflicts":
      return `Rebase ${ref(e)}`;
    case "pulls":
      return `Review ${setOf(e)}`;
    case "commit":
    case "push":
      return buttonOf(e);
    case "review":
      return `Review ${e.pr ? ref(e) : many(a.diff?.files ?? 0, "file")}`;
    case "shipped":
      return factOf(e);
    case "read":
      return "Read what it says";
  }
}

/** The entry's own button; `short`: beside `briefOf` in a short window's line. */
export function buttonOf(e: Entry, short = false): string {
  const { agent: a } = e;
  switch (e.left) {
    case "merge":
      return short ? "Merge…" : `Merge ${ref(e)}…`;
    case "question":
      return "Answer…";
    case "cutOff":
      return (a.autoResume && ticketActions(a.autoResume, { ended: a.parked?.ended })?.resume) || ACTIONS.resumeTurn.label;
    case "checks":
      return "Make it green";
    case "comments": {
      const items = e.comments?.items ?? [];
      return groupSendLabel(items.slice(0, GROUP_ROWS), items.length, false);
    }
    case "conflicts":
      return short ? "Rebase" : "Rebase and resolve";
    case "commit":
      return short ? "Commit" : (localStep(e) ?? "");
    case "push":
      return short ? "Push" : (localStep(e) ?? "");
    case "pulls":
    case "review":
      return ACTIONS.review.label;
    case "shipped":
      return ACTIONS.markDone.label;
    case "read":
      return short ? "Open" : ACTIONS.openSession.label;
  }
}

/** A line or two under the fact: what the agent said, or what is behind it. Nothing that the fact says already. */
export function sayingOf(e: Entry, now: number): string | undefined {
  const { agent: a } = e;
  const said = restingLine(a);
  const from = (): string | undefined => {
    switch (e.left) {
      case "cutOff": {
        const ended = a.parked?.ended;
        if (ended) return a.autoResume && a.autoResume.reason !== ended.reason ? a.autoResume.reason : endedWords(ended, now).detail[0];
        return a.autoResume?.reason ?? said?.text;
      }
      case "comments": {
        const first = e.comments?.items[0];
        return first && `${writer(first)}: ${excerpt(first.text)}`;
      }
      case "pulls": {
        const [set] = e.sets;
        return set && [adviceLine(set), set.title].filter(Boolean).join(" · ");
      }
      // Its last line is the question itself.
      case "question":
        return said?.recap?.text;
      default:
        return said?.text;
    }
  };
  const text = from() || a.title;
  return text === factOf(e) ? undefined : text;
}
