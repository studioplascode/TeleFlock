import { describe, expect, test } from "bun:test";
import type { PrFeedbackInfo, PrFeedbackItem, PrFeedbackPull } from "@/core/gen";
import { BATCH_MAX_MS, goesLine, INBOX_ROWS, inboxSendLabel, sources, stripTitle as stripTitleOf, untrustedConfirm, waitsForYou } from "./model";
import {
  asideLine,
  autoLine,
  BATCH_MS,
  chipGroups,
  clock,
  excerpt,
  groupLabel,
  inboxGroups,
  label,
  mineNote,
  onCard,
  ownPostLine,
  pullRef,
  reviveLabel,
  sectionTitle,
  shown,
  strippedNote,
  stripTitle,
  trustNote,
  whereLine,
} from "./model";

const item = (over: Partial<PrFeedbackItem> = {}): PrFeedbackItem => ({
  id: "fb1",
  agentId: "a1",
  agentName: "ana",
  repo: "acme/app",
  number: 42,
  kind: "line",
  author: "alice",
  trusted: true,
  path: "src/url.ts",
  line: 42,
  text: "Breaks for IPv6 hosts.",
  url: "https://github.com/acme/app/pull/42#discussion_r1",
  at: 1000,
  ...over,
});

const pull = (over: Partial<PrFeedbackPull> = {}): PrFeedbackPull => ({ agentId: "a1", repo: "acme/app", number: 42, autoSend: true, rounds: 1, maxRounds: 3, ...over });

describe("auto-send's comments and the strip's sources", () => {
  test("what auto-send will take waits for nobody: out of the Inbox and the counts, with when it goes", () => {
    const auto = item({ id: "a", issue: true, number: 412, kind: "comment", auto: true, goesAt: 5 * 60_000 });
    const waits = item({ id: "w" });
    expect([auto, waits].filter(waitsForYou).map((i) => i.id)).toEqual(["w"]);
    const info: PrFeedbackInfo = { rev: 1, items: [auto], pulls: [], aside: [] };
    expect(inboxGroups([{ hostId: "h", info }], () => ({ name: "ana" }) as never)).toEqual([]);
    expect(goesLine(auto, 2 * 60_000)).toBe("goes by itself in ≈3 min");
    expect(goesLine(auto, 4 * 60_000 + 30_000)).toBe("goes by itself in under a minute");
    expect(goesLine(auto, 5 * 60_000 + 30_000)).toBe("goes by itself in under a minute");
    // A minute late, a delivery failed: no more promising it's about to go (tf-hostd hands it to the user soon).
    expect(goesLine(auto, 6 * 60_000)).toBe("auto-send is retrying");
  });

  test("a strip showing only auto-send's line is titled by its issue, not PR feedback", () => {
    expect(stripTitleOf([], [pull({ number: 412, issue: true })])).toBe("Issue #412");
    expect(stripTitleOf([], [pull()])).toBe("PR feedback");
    expect(stripTitleOf([], [pull(), pull({ number: 412, issue: true })])).toBe("Feedback");
  });

  test("an issue's chip spans at most 10 minutes, and chips name their source when the strip holds more than one", () => {
    const at = (n: number) => item({ id: `c${n}`, issue: true, number: 412, kind: "comment", at: n * 2 * 60_000 });
    expect(BATCH_MAX_MS).toBe(10 * 60_000);
    expect(chipGroups([0, 1, 2, 3, 4, 5, 6].map(at)).map((g) => g.length)).toEqual([6, 1]);
    const pr = item({ id: "p" });
    expect(sources([pr, at(0)])).toBe(2);
    expect(groupLabel([at(0)], true)).toContain(" · #412 · ");
    expect(groupLabel([pr], true)).toBe("💬 @alice · #42 · src/url.ts:42");
    expect(groupLabel([pr])).toBe("💬 @alice · src/url.ts:42");
  });
});

describe("PR feedback words", () => {
  test("a chip names its author and where, as tf-hostd's notifications do", () => {
    expect(label(item())).toBe("💬 @alice · src/url.ts:42");
    expect(label(item({ kind: "review", verdict: "changesRequested", author: "coderabbitai[bot]", bot: true }))).toBe("💬 @coderabbitai · changes requested");
    expect(label(item({ kind: "comment", path: undefined, line: undefined }))).toBe("💬 @alice · comment");
    expect(label(item({ line: undefined }))).toBe("💬 @alice · src/url.ts");
  });

  test("the excerpt skips the HTML comments review bots open with", () => {
    expect(excerpt("<!-- walkthrough_start -->\n\n**Actionable comments posted: 2**\nmore")).toBe("**Actionable comments posted: 2**");
    expect(excerpt("x".repeat(300), 10)).toBe(`${"x".repeat(9)}…`);
  });

  test("feedback that needs a tap says why", () => {
    expect(trustNote(item())).toBeUndefined();
    expect(trustNote(item({ trusted: false, access: "contributor" }))).toContain("@alice has no write access to the repository (contributor)");
    expect(trustNote(item({ trusted: false, bot: true, author: "sneaky[bot]" }))).toContain("settings don't list");
  });

  test("auto-send's line counts rounds, says when it stopped or is paused, and is absent while off", () => {
    expect(autoLine(pull())).toBe("Auto-send on #42 · 1 of 3 rounds");
    expect(autoLine(pull({ rounds: 3 }))).toBe("Auto-send stopped after 3 rounds on #42");
    expect(autoLine(pull({ paused: true }))).toBe("Auto-send paused on #42");
    expect(autoLine(pull({ autoSend: false }))).toBeUndefined();
    expect(autoLine(pull({ forge: "gitlab", number: 7 }))).toBe("Auto-send on !7 · 1 of 3 rounds");
    // A GitLab issue is #12, never a merge request's !12.
    expect(autoLine(pull({ forge: "gitlab", number: 12, issue: true }))).toBe("Auto-send on #12 · 1 of 3 rounds");
  });
});

describe("an issue's comments", () => {
  const at = new Date(2026, 11, 16, 23, 31).getTime();
  const comment = (over: Partial<PrFeedbackItem> = {}) => item({ kind: "comment", path: undefined, line: undefined, issue: true, number: 412, at, ...over });

  test("a chip names the author (your own account as @you) and when it was written", () => {
    expect(clock(at)).toBe("23:31");
    expect(label(comment({ mine: true, author: "aron" }))).toBe("💬 @you · 23:31");
    expect(label(comment({ author: "lanefan99", trusted: false }))).toBe("💬 @lanefan99 · 23:31");
    expect(label(comment({ edited: true }))).toBe("💬 @alice · edited 23:31");
    expect(pullRef(comment({ forge: "gitlab" }))).toBe("#412");
  });

  test("one author's comments a few minutes apart are one chip; another author, a later batch and PR feedback are their own", () => {
    const groups = chipGroups([
      comment({ id: "a1", author: "aron", mine: true }),
      comment({ id: "s1", author: "lanefan99", trusted: false, at: at + 60_000 }),
      comment({ id: "a2", author: "aron", mine: true, at: at + 2 * 60_000 }),
      comment({ id: "a3", author: "aron", mine: true, at: at + 2 * 60_000 + BATCH_MS }),
      comment({ id: "a4", author: "aron", mine: true, at: at + 2 * 60_000 + BATCH_MS + 1 + BATCH_MS }),
      item({ id: "p1", at: at + 30_000 }),
      item({ id: "p2", at: at + 40_000 }),
    ]);
    expect(groups.map((g) => g.map((i) => i.id))).toEqual([["a1", "a2", "a3"], ["p1"], ["p2"], ["s1"], ["a4"]]);
    expect(groupLabel(groups[0]!)).toBe("💬 @you · 23:31 +2");
  });

  test("the strip, the Inbox and Send say what waits", () => {
    expect(stripTitle([comment(), comment({ id: "x" })])).toBe("Issue #412");
    expect(stripTitle([comment(), comment({ id: "x", number: 7 })])).toBe("Issue comments");
    expect(stripTitle([item()])).toBe("PR feedback");
    expect(stripTitle([item(), comment()])).toBe("Feedback");
    expect(sectionTitle([comment()])).toBe("Issue comments");
    expect(reviveLabel([comment()])).toBe("Revive & send");
    expect(reviveLabel([item(), comment()])).toBe("Revive & address");
    expect(whereLine([item(), comment(), comment({ id: "x" })])).toBe("#42, issue #412");
  });
});

describe("whose a comment written with the host's account is", () => {
  const at = new Date(2026, 11, 16, 23, 32).getTime();
  const comment = (over: Partial<PrFeedbackItem> = {}) => item({ kind: "comment", path: undefined, line: undefined, issue: true, number: 412, at, mine: true, author: "labuser", ...over });

  test("@you is the host's gh (glab) account, by the user or one of their agents, and goes only when sent", () => {
    expect(label(comment())).toBe("💬 @you · 23:32");
    expect(mineNote(comment())).toBe("Posted with your gh account, by you or one of your agents: it goes only when you send it");
    expect(mineNote(comment({ forge: "gitlab" }))).toBe("Posted with your glab account, by you or one of your agents: it goes only when you send it");
  });

  test("another agent's post is named for it, needs a tap and never passes for the user's", () => {
    const theirs = comment({ postedBy: "ana", trusted: false });
    expect(label(theirs)).toBe("💬 posted by ana · 23:32");
    expect(trustNote(theirs)).toBe("The agent ana posted it with your gh account: never sent by itself, and the agent gets it marked untrusted.");
    // Its own chip, apart from the user's own comments a moment later.
    expect(chipGroups([theirs, comment({ id: "y", at: at + 1000, trusted: true })]).map((g) => g.length)).toEqual([1, 1]);
    expect(onCard(theirs)).toBe(false);
  });

  test("what only looks like the agent's own post waits hidden until the user opens it", () => {
    const own = comment({ id: "o", ownPost: true, trusted: true });
    const yours = comment({ id: "y", trusted: true });
    expect(shown([own, yours]).map((i) => i.id)).toEqual(["y"]);
    expect(shown([own, yours], true).map((i) => i.id)).toEqual(["o", "y"]);
    expect(ownPostLine([own, yours])).toBe("Looks like an agent's own post");
    expect(ownPostLine([own, { ...own, id: "o2" }])).toBe("2 look like an agent's own posts");
    expect(ownPostLine([yours])).toBeUndefined();
    expect(onCard(own)).toBe(false);
  });

  test("hidden text taken out, and comments put aside, are said", () => {
    expect(strippedNote(comment({ stripped: true }))).toContain("Hidden text (invisible characters, HTML and Markdown comments) was taken out");
    expect(strippedNote(comment())).toBeUndefined();
    expect(asideLine({ agentId: "a1", untrusted: 12, trusted: 0 })).toBe("12 older outsider comments set aside");
    expect(asideLine({ agentId: "a1", untrusted: 0, trusted: 1 })).toBe("1 older comment set aside");
    expect(asideLine({ agentId: "a1", untrusted: 3, trusted: 2 })).toBe("3 older outsider comments and 2 others set aside");
    expect(asideLine(undefined)).toBeUndefined();
  });
});

describe("the Inbox's PR feedback", () => {
  const info = (items: PrFeedbackItem[]): PrFeedbackInfo => ({ rev: 1, items, pulls: [] });

  test("Send says it takes only the comments a row lists, and asks first when one of them is untrusted", () => {
    const many = Array.from({ length: 9 }, (_, n) => item({ id: `c${n}`, at: n }));
    const listed = many.slice(0, INBOX_ROWS);
    expect(inboxSendLabel(listed, many.length, false)).toBe("Send these 6");
    expect(inboxSendLabel(many.slice(0, 3), 3, false)).toBe("Send all 3");
    expect(inboxSendLabel([many[0]!], 1, false)).toBe("Send");
    expect(inboxSendLabel(listed, many.length, true)).toBe("Revive & address");
    expect(untrustedConfirm(listed, "ana")).toBeUndefined();
    const ask = untrustedConfirm([item({ trusted: false }), item({ id: "w" }), item({ id: "p", trusted: false, postedBy: "bob" })], "ana");
    expect(ask?.title).toBe("Send 2 untrusted comments to ana?");
    expect(ask?.body.startsWith("2 of the 3 comments come from someone without write access")).toBe(true);
    expect(ask?.body).toContain("Full text shows everything ana will read");
    expect(untrustedConfirm([item({ trusted: false })], "ana")?.title).toBe("Send an untrusted comment to ana?");
    expect(untrustedConfirm([item({ trusted: false }), item({ id: "w" })], "ana")?.body.startsWith("1 of the 2 comments comes from")).toBe(true);
  });

  test("an agent whose card asks keeps its outsiders' comments here (the card never sends them); hidden ones stay in the strip", () => {
    const agents: Record<string, { name: string; needs?: { requestId?: string }; archived: boolean }> = {
      "forge/a1": { name: "ana", archived: false, needs: { requestId: "prfb:agent:a1:9c1f04d2b7e35a60" } },
      "forge/a2": { name: "bob", archived: false },
    };
    const groups = inboxGroups(
      [
        {
          hostId: "forge",
          info: {
            ...info([
              item({ id: "held", agentId: "a1", held: true, at: 10 }),
              item({ id: "outsider", agentId: "a1", trusted: false, at: 20 }),
              item({ id: "own", agentId: "a2", ownPost: true, at: 5 }),
              item({ id: "b1", agentId: "a2", at: 30 }),
            ]),
            aside: [{ agentId: "a2", untrusted: 12, trusted: 0 }],
          },
        },
      ],
      (hostId, agentId) => agents[`${hostId}/${agentId}`] as never,
    );
    expect(groups.map((g) => [g.agentName, g.items.map((i) => i.id), g.aside?.untrusted])).toEqual([
      ["ana", ["outsider"], undefined],
      ["bob", ["b1"], 12],
    ]);
  });

  test("groups per agent, longest waiting first, and leaves out agents whose card asks in Needs you", () => {
    const agents: Record<string, { name: string; needs?: { requestId?: string }; parked?: object; archived: boolean }> = {
      "forge/a1": { name: "ana", archived: false },
      "forge/a2": { name: "bob", archived: false, parked: { at: 1 } },
      "forge/a3": { name: "cy", archived: false, needs: { requestId: "prfb:agent:a3:9c1f04d2b7e35a60" } },
      "forge/a4": { name: "dee", archived: false, needs: { requestId: "q-17" } },
    };
    const groups = inboxGroups(
      [
        {
          hostId: "forge",
          info: info([
            item({ id: "1", agentId: "a1", at: 300 }),
            item({ id: "2", agentId: "a2", at: 100 }),
            item({ id: "3", agentId: "a1", at: 400 }),
            item({ id: "4", agentId: "a3", at: 50 }),
            item({ id: "5", agentId: "a4", at: 200 }),
            // An agent the host no longer has.
            item({ id: "6", agentId: "gone", at: 10 }),
          ]),
        },
      ],
      // The test's agents table, as the store's agents by key.
      (hostId, agentId) => agents[`${hostId}/${agentId}`] as never,
    );
    expect(groups.map((g) => [g.agentName, g.parked, g.items.map((i) => i.id)])).toEqual([
      ["bob", true, ["2"]],
      // An agent asking omp's own question still gets its PR feedback listed here.
      ["dee", false, ["5"]],
      ["ana", false, ["1", "3"]],
    ]);
  });
});
