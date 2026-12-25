import { describe, expect, test } from "bun:test";
import { IDLE_GRACE_MS, type PendingSend, queueKey, type Reconciled, reconcileQueue } from "./queue";

/** A steer the host took at 0. */
const send = (text: string, over: Partial<PendingSend> = {}): PendingSend => ({ id: "1", text, images: [], kind: "steer", at: 0, before: [], state: "sent", asked: true, sentAt: 0, seen: false, ...over });
const empty = { steering: [], followUp: [] };
const mine = (r: Reconciled) => r.chips.map((c) => [c.kind, c.own !== undefined]);

describe("queued message echo", () => {
  test("shows at once, then hands over to the host's chip under the same key", () => {
    const p = send("fix the test", { state: "sending", sentAt: undefined });
    const first = reconcileQueue([p], empty, [], true, 10);
    expect(first.chips).toEqual([{ id: "steer:fix the test#1", text: "fix the test", kind: "steer", own: p }]);
    expect(first.keep).toEqual([p]);
    const listed = reconcileQueue([p], { steering: ["fix the test"], followUp: [] }, [], true, 20);
    expect(listed.chips).toEqual([{ id: "steer:fix the test#1", text: "fix the test", kind: "steer", own: undefined }]);
    expect(listed.keep).toEqual([{ ...p, seen: true }]);
    // Gone from the host's queue after being listed: delivered or pulled back.
    expect(reconcileQueue(listed.keep, empty, [], true, 30)).toEqual({ chips: [], turns: [], keep: [] });
  });

  test("drops when a new user row with its text lands, not an old one", () => {
    const p = send("again", { before: ["u1"] });
    expect(reconcileQueue([p], empty, [{ id: "u1", text: "again" }], true, 10).keep).toEqual([p]);
    expect(reconcileQueue([p], empty, [{ id: "u1", text: "again" }, { id: "u2", text: "again" }], true, 10).keep).toEqual([]);
    // One landed row resolves one of two identical sends.
    const twice = [p, { ...p, id: "2" }];
    expect(reconcileQueue(twice, empty, [{ id: "u2", text: "again" }], true, 10).keep).toEqual([{ ...p, id: "2" }]);
  });

  test("matches the host's flattened chip text and keeps follow-ups after steers", () => {
    const f = send("a\nb", { kind: "follow" });
    const s = send("now", { id: "2" });
    const { chips } = reconcileQueue([f, s], { steering: ["first"], followUp: ["later"] }, [], true, 10);
    expect(chips.map((c) => [c.kind, c.text, c.own !== undefined])).toEqual([
      ["steer", "first", false],
      ["steer", "now", true],
      ["follow", "later", false],
      ["follow", "a\nb", true],
    ]);
    expect(reconcileQueue([f], { steering: [], followUp: ["a ↵ b"] }, [], true, 10).chips.map((c) => c.own)).toEqual([undefined]);
    expect(queueKey(" a ↵ b\n")).toBe("a b");
  });

  test("an unlisted echo expires once the agent is idle, never while the call is in flight", () => {
    const p = send("late", { at: 0 });
    expect(reconcileQueue([p], empty, [], false, IDLE_GRACE_MS - 1).keep).toEqual([p]);
    expect(reconcileQueue([p], empty, [], true, IDLE_GRACE_MS + 1).keep).toEqual([p]);
    expect(reconcileQueue([p], empty, [], false, IDLE_GRACE_MS + 1).keep).toEqual([]);
    expect(reconcileQueue([{ ...p, state: "sending", sentAt: undefined }], empty, [], false, IDLE_GRACE_MS + 1).keep).toHaveLength(1);
  });

  test("a delivered steer leaves the strip with its row, though the host still lists it", () => {
    // The user's case: both steers landed, the host's queue (lagging the transcript) still listed
    // them, and their chips stood there, while pulling one back found nothing.
    const a = send("only play the city builder", { seen: true });
    const b = send("don't build anything yet", { id: "2", seen: true });
    const lagging = { steering: ["only play the city builder", "don't build anything yet"], followUp: [] };
    const rows = [
      { id: "u7", text: "only play the city builder" },
      { id: "u8", text: "don't build anything yet" },
    ];
    const landed = reconcileQueue([a, b], lagging, rows, true, 10);
    expect(landed.chips).toEqual([]);
    expect(landed.keep).toEqual([
      { ...a, landed: "u7" },
      { ...b, landed: "u8" },
    ]);
    // Still lagging a second later: still hidden, and the rows count once.
    expect(reconcileQueue(landed.keep, lagging, rows, true, 1010)).toEqual({ chips: [], turns: [], keep: landed.keep });
    // The host caught up: nothing is left.
    expect(reconcileQueue(landed.keep, empty, rows, true, 2010)).toEqual({ chips: [], turns: [], keep: [] });
  });

  test("what tf-hostd holds for the MCP reload comes last, apart from omp's queue and this client's sends", () => {
    const f = send("and then the docs", { kind: "follow" });
    const host = { steering: ["now"], followUp: ["later"], afterReload: ["I reloaded the `github` MCP server in this session. Please retry the `search_issues` call that failed."] };
    const held = reconcileQueue([f], host, [], true, 10);
    expect(mine(held)).toEqual([
      ["steer", false],
      ["follow", false],
      ["follow", true],
      ["afterReload", false],
    ]);
    // A send of the same words is no listing of the held one.
    expect(held.keep).toEqual([f]);
    expect(mine(reconcileQueue([send(host.afterReload[0]!, { kind: "follow" })], host, [], true, 10))).toEqual([
      ["steer", false],
      ["follow", false],
      ["follow", true],
      ["afterReload", false],
    ]);
  });

  test("a landed send hides only the oldest listing of its text, never a newer identical one", () => {
    const old = send("continue", { seen: true, landed: "u1" });
    const again = send("continue", { id: "2", state: "sending", sentAt: undefined, before: ["u1"] });
    const both = { steering: ["continue", "continue"], followUp: [] };
    const r = reconcileQueue([old, again], both, [{ id: "u1", text: "continue" }], true, 10);
    expect(mine(r)).toEqual([["steer", false]]);
    expect(r.keep).toEqual([old, { ...again, seen: true }]);
    // The host dropped the delivered one: the queued one keeps its chip, the landed send goes.
    const one = reconcileQueue(r.keep, { steering: ["continue"], followUp: [] }, [{ id: "u1", text: "continue" }], true, 20);
    expect(one.chips.map((c) => c.text)).toEqual(["continue"]);
    expect(one.keep).toEqual([{ ...again, seen: true }]);
  });

  test("a message that starts a turn stands at the end of the transcript until its row lands, however long the host takes", () => {
    const p = send("ship it", { kind: "turn", state: "sending", sentAt: undefined });
    const waiting = reconcileQueue([p], empty, [], false, 10 * 60_000);
    expect(waiting).toEqual({ chips: [], turns: [p], keep: [p] });
    // The turn it started runs already: its row takes over in the same step, never both or neither.
    expect(reconcileQueue([p], empty, [{ id: "u3", text: "ship it" }], true, 20)).toEqual({ chips: [], turns: [], keep: [] });
    // omp recorded it in other words: it goes a moment after the host took it, though the agent works.
    const taken = { ...p, state: "sent" as const, sentAt: 0 };
    expect(reconcileQueue([taken], empty, [], true, IDLE_GRACE_MS - 1).turns).toEqual([taken]);
    expect(reconcileQueue([taken], empty, [], true, IDLE_GRACE_MS + 1).keep).toEqual([]);
  });

  test("a message that never left is nobody's row: the same words sent by another don't take it away", () => {
    const p = send("continue", { kind: "turn", state: "failed", asked: false, sentAt: 5, error: { title: "Not sent" } });
    expect(reconcileQueue([p], empty, [{ id: "u9", text: "continue" }], false, 10).turns).toEqual([p]);
    // Asked for, and the answer was lost: the row is its own.
    expect(reconcileQueue([{ ...p, state: "waiting", asked: true }], empty, [{ id: "u9", text: "continue" }], false, 10).keep).toEqual([]);
  });
});
