import { describe, expect, test } from "bun:test";
import { type KeyTarget, resumeTargetAt } from "./target";

/** A stand-in element: its attributes, tag and parent; `closest` matches `[attr]` and `[role='x']` selectors as the DOM does. */
interface Fake extends KeyTarget {
  attrs: Record<string, string>;
  parent?: Fake;
  getAttribute(name: string): string | null;
}

function el(attrs: Record<string, string> = {}, parent?: Fake, tagName = "DIV"): Fake {
  const self: Fake = {
    attrs,
    parent,
    tagName,
    getAttribute: (name: string) => attrs[name] ?? null,
    closest(selectors: string) {
      const matches = (node: Fake) =>
        selectors.split(",").some((sel) => {
          const m = /^\[([\w-]+)(?:='([^']*)')?\]$/.exec(sel.trim());
          return m != null && node.attrs[m[1]!] !== undefined && (m[2] === undefined || node.attrs[m[1]!] === m[2]);
        });
      for (let node: Fake | undefined = self; node; node = node.parent) if (matches(node)) return node;
      return null;
    },
  };
  return self;
}

const F5 = false;
const ALT_R = true;

describe("resumeTargetAt", () => {
  const body = el();
  const session = el({ "data-session-root": "h::a1" }, body);
  const composer = el({}, session, "TEXTAREA");
  const viewer = el({ role: "dialog", "data-subagent-of": "h::a1", "data-subagent-id": "explore-2", "data-subagent-name": "Explore" }, body);

  test("the session view focus is in, its composer included (Alt+R too)", () => {
    expect(resumeTargetAt(composer, ALT_R, "h::other")).toEqual({ key: "h::a1" });
    expect(resumeTargetAt(el({}, session, "BUTTON"), F5, null)).toEqual({ key: "h::a1" });
  });

  test("the subagent whose viewer holds focus, not its parent", () => {
    expect(resumeTargetAt(el({}, viewer, "TEXTAREA"), F5, "h::a1")).toEqual({ key: "h::a1", subagent: { id: "explore-2", name: "Explore" } });
  });

  test("the sidebar row or board card in focus, whatever session is open", () => {
    expect(resumeTargetAt(el({ "data-sidebar-agent": "h::a2" }, body, "BUTTON"), F5, "h::a1")).toEqual({ key: "h::a2" });
    expect(resumeTargetAt(el({}, el({ "data-agent-key": "h::a3" }, body), "BUTTON"), ALT_R, null)).toEqual({ key: "h::a3" });
  });

  test("focus anywhere else goes to the open session's agent or the board's selected card", () => {
    expect(resumeTargetAt(el({}, body, "BUTTON"), F5, "h::a1")).toEqual({ key: "h::a1" });
    expect(resumeTargetAt(body, ALT_R, "h::a1")).toEqual({ key: "h::a1" });
    expect(resumeTargetAt(null, F5, "h::a4")).toEqual({ key: "h::a4" });
    expect(resumeTargetAt(body, F5, null)).toBeNull();
  });

  test("menus and dialogs keep the keys; fields outside a session keep Alt+R, not F5", () => {
    expect(resumeTargetAt(el({}, el({ role: "menu" }, body)), F5, "h::a1")).toBeNull();
    expect(resumeTargetAt(el({}, el({ role: "dialog" }, body), "INPUT"), F5, "h::a1")).toBeNull();
    const search = el({}, body, "INPUT");
    expect(resumeTargetAt(search, ALT_R, "h::a1")).toBeNull();
    expect(resumeTargetAt(search, F5, "h::a1")).toEqual({ key: "h::a1" });
  });
});
