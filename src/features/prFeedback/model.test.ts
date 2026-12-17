import { describe, expect, test } from "bun:test";
import type { PrFeedbackInfo, PrFeedbackItem, PrFeedbackPull } from "@/core/gen";
import { autoLine, excerpt, inboxGroups, label, trustNote } from "./model";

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
  });
});

describe("the Inbox's PR feedback", () => {
  const info = (items: PrFeedbackItem[]): PrFeedbackInfo => ({ rev: 1, items, pulls: [] });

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
