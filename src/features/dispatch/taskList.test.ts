import { afterEach, describe, expect, test } from "bun:test";
import { memoryLocalStorage } from "@/core/test/memoryLocalStorage";
import { draftSent, takenIn, takeTask, useTaken } from "./taken";
import {
  addTasks,
  clearSentTasks,
  clearTaskList,
  MAX_LIST_CHARS,
  MAX_TASKS,
  parseTaskList,
  progressWords,
  readLists,
  removeTask,
  restoreTask,
  restoreTaskList,
  savedLists,
  type TaskList,
  taskItemsSent,
  useTaskLists,
} from "./taskList";

// The lists persist to localStorage, which bun doesn't provide: an in-memory stand-in (the stores look it up at each call).
const mem = memoryLocalStorage();

const THREAD = "h1\u0000/src/app";
const items = () => useTaskLists.getState().lists[THREAD]?.items ?? [];
const texts = () => items().map((i) => i.text);

afterEach(() => {
  useTaskLists.setState({ lists: {} });
  useTaken.setState({ drafts: {} });
  for (const k of Object.keys(mem)) delete mem[k];
});

describe("reading a pasted list", () => {
  test("bullets, numbers and checkboxes start tasks; ticked boxes, headings and a lead-in are left out", () => {
    const pasted = [
      "Before the release:",
      "",
      "## Backend",
      "- Fix the flaky login test",
      "* Add rate limiting",
      "+ Cache the session lookups",
      "• Rename the config keys",
      "·Drop the old migrations",
      "– Bump herdr",
      "— Update the changelog",
      "1. Write the release notes",
      "2) Tag the release",
      "(3) Announce it",
      "a) Check the Android build",
      "- [ ] Translate the new strings",
      "- [x] Merge the docs PR",
      "  - and its screenshots",
      "[ ] Review the error messages",
      "☑ Bump the version",
      "**Frontend**",
      "- #142 keep the board order",
    ].join("\n");
    expect(parseTaskList(pasted)).toEqual({
      tasks: [
        "Fix the flaky login test",
        "Add rate limiting",
        "Cache the session lookups",
        "Rename the config keys",
        "Drop the old migrations",
        "Bump herdr",
        "Update the changelog",
        "Write the release notes",
        "Tag the release",
        "Announce it",
        "Check the Android build",
        "Translate the new strings",
        "Review the error messages",
        "#142 keep the board order",
      ],
      over: 0,
    });
  });

  test("sub-items and indented or wrapped lines stay with their task; a blank line ends a wrapped one", () => {
    const pasted = [
      "Frontend:",
      "1. Board",
      "   - fix the flight animation",
      "   - keep the order",
      "2. Inbox",
      "",
      "   The answer card jumps when a toast shows.",
      "- Fix the race in the uploader where a retry can start before",
      "the previous attempt released its lock",
      "Backend:",
      "  - rate limiting",
      "  - session cache",
      "",
      "Ping me when it's done",
    ].join("\r\n");
    expect(parseTaskList(pasted).tasks).toEqual([
      "Board\n- fix the flight animation\n- keep the order",
      "Inbox\n\nThe answer card jumps when a toast shows.",
      "Fix the race in the uploader where a retry can start before\nthe previous attempt released its lock",
      "rate limiting",
      "session cache",
      // Not a heading, a lead-in or a wrapped line: a task of its own, never dropped.
      "Ping me when it's done",
    ]);
  });

  test("plain lines are a task each when nothing is bulleted; an underlined line is a heading", () => {
    expect(parseTaskList("Todo\n====\nFix login on Safari\n  it logs out after a minute\nAdd dark mode\n\n\nUpdate the docs  ").tasks).toEqual([
      "Fix login on Safari\n  it logs out after a minute",
      "Add dark mode",
      "Update the docs",
    ]);
    // A line ending in ":" over lines indented under it is a task with them.
    expect(parseTaskList("Fix these files:\n  a.ts\n  b.ts").tasks).toEqual(["Fix these files:\n  a.ts\n  b.ts"]);
    expect(parseTaskList("  \n\n## Notes\n---\n- [x] done").tasks).toEqual([]);
  });

  test("the same task twice is one; tasks past the cap are counted; long ones stay whole", () => {
    expect(parseTaskList("- Fix login\n-   fix   LOGIN  \n- Fix login").tasks).toEqual(["Fix login"]);
    const many = parseTaskList(Array.from({ length: MAX_TASKS + 20 }, (_, i) => `- Task ${i + 1}`).join("\n"));
    expect(many.tasks).toHaveLength(MAX_TASKS);
    expect(many.tasks.at(-1)).toBe(`Task ${MAX_TASKS}`);
    expect(many.over).toBe(20);
    // Two tasks the same for their first 4,000 characters are two, each as pasted: what goes out is never cut.
    const head = "x".repeat(4000);
    expect(parseTaskList(`- ${head} then a\n- ${head} then b\n- ${"y".repeat(9000)}`).tasks).toEqual([`${head} then a`, `${head} then b`, "y".repeat(9000)]);
  });
});

describe("a thread's task list", () => {
  test("a list is made, then added to: what it has already, or past the cap, is left out", () => {
    expect(addTasks(THREAD, ["Fix login", "Dark mode"], 1000)).toEqual({ added: 2, known: 0, full: 0, tooLong: 0 });
    expect(addTasks(THREAD, ["fix  LOGIN", "Docs"], 2000)).toEqual({ added: 1, known: 1, full: 0, tooLong: 0 });
    expect(texts()).toEqual(["Fix login", "Dark mode", "Docs"]);
    expect(progressWords(items())).toBe("3 of 3 left");
    expect(addTasks(THREAD, Array.from({ length: MAX_TASKS }, (_, i) => `Task ${i}`), 3000)).toEqual({ added: MAX_TASKS - 3, known: 0, full: 3, tooLong: 0 });
    expect(items()).toHaveLength(MAX_TASKS);
    // Other threads have lists of their own.
    expect(useTaskLists.getState().lists["h1\u0000/src/other"]).toBeUndefined();
  });

  test("tasks are kept whole, across a reload too; a list the device couldn't keep takes none of them", async () => {
    const head = "x".repeat(4000);
    expect(addTasks(THREAD, [`${head} then a`, `${head} then b`], 1000)).toEqual({ added: 2, known: 0, full: 0, tooLong: 0 });
    expect(texts()).toEqual([`${head} then a`, `${head} then b`]);
    const saved = mem["tf.dispatch.taskLists"];
    useTaskLists.setState({ lists: {} });
    mem["tf.dispatch.taskLists"] = saved ?? "";
    await useTaskLists.persist.rehydrate();
    expect(texts()).toEqual([`${head} then a`, `${head} then b`]);
    // Past MAX_LIST_CHARS with the items it has: nothing is added (the panel keeps the paste and says why).
    const had = texts().join("").length;
    expect(addTasks(THREAD, ["Docs", "z".repeat(MAX_LIST_CHARS)], 2000)).toEqual({ added: 0, known: 0, full: 0, tooLong: had + 4 + MAX_LIST_CHARS });
    expect(texts()).toEqual([`${head} then a`, `${head} then b`]);
  });

  test("an item put in the task box is sent with the draft while the draft still holds its first line", () => {
    addTasks(THREAD, ["Fix login\n- on Safari", "Dark mode"], 1000);
    const [a, b] = items();
    if (!a || !b) throw new Error("no items");
    takeTask("draft", { kind: "item", id: a.id, thread: THREAD, task: a.text });
    // Edited in the task box, it is still the item.
    const edited = takenIn("draft", "Fix login\n- on Safari and Firefox");
    expect(edited).toEqual({ taken: expect.objectContaining({ kind: "item", id: a.id }) });
    draftSent("draft", edited.taken, "e1");
    expect(items()[0]).toMatchObject({ sent: expect.any(Number), entry: "e1" });
    expect(useTaken.getState().drafts.draft).toBeUndefined();
    // Rewritten, it is not: it stays to send.
    takeTask("draft", { kind: "item", id: b.id, thread: THREAD, task: b.text });
    const other = takenIn("draft", "Something else entirely");
    expect(other).toEqual({});
    draftSent("draft", other.taken, "e2");
    expect(items()[1]?.sent).toBeUndefined();
    expect(progressWords(items())).toBe("1 of 2 left");
  });

  test("sent at once, deleted and brought back, the sent ones cleared, the list cleared and brought back", () => {
    addTasks(THREAD, ["Fix login", "Dark mode", "Docs"], 1000);
    const [a, b, c] = items();
    if (!a || !b || !c) throw new Error("no items");
    taskItemsSent(THREAD, [{ id: b.id, entry: "e1" }], 2000);
    expect(items()[1]).toEqual({ ...b, sent: 2000, entry: "e1" });

    const removed = removeTask(THREAD, c.id, 3000);
    expect(removed).toEqual({ item: c, index: 2 });
    expect(texts()).toEqual(["Fix login", "Dark mode"]);
    if (!removed) throw new Error("not removed");
    restoreTask(THREAD, removed, 4000);
    restoreTask(THREAD, removed, 4000);
    expect(texts()).toEqual(["Fix login", "Dark mode", "Docs"]);

    expect(clearSentTasks(THREAD)).toBe(1);
    expect(texts()).toEqual(["Fix login", "Docs"]);

    const list = clearTaskList(THREAD);
    expect(useTaskLists.getState().lists[THREAD]).toBeUndefined();
    addTasks(THREAD, ["New one"], 5000);
    if (!list) throw new Error("no list");
    restoreTaskList(THREAD, list, 6000);
    expect(texts()).toEqual(["Fix login", "Docs", "New one"]);
    // The last one sent: all sent.
    taskItemsSent(THREAD, items().map((i, n) => ({ id: i.id, entry: `e${n}` })));
    expect(progressWords(items())).toBe("All 3 sent");
  });

  test("lists and the item in a draft are kept across a reload; a suggestion in a draft isn't", async () => {
    addTasks(THREAD, ["Fix login", "Dark mode"], 1000);
    const [a] = items();
    if (!a) throw new Error("no items");
    takeTask("draft", { kind: "item", id: a.id, thread: THREAD, task: a.text });
    takeTask("other draft", { kind: "suggestion", id: "todo:a", listKey: "place", thread: THREAD, task: "Fix the TODOs" });
    const lists = mem["tf.dispatch.taskLists"];
    const taken = mem["tf.dispatch.taken"];
    expect(lists && JSON.parse(lists).version).toBe(1);

    // A reload: the stores start empty and read what was saved.
    useTaskLists.setState({ lists: {} });
    useTaken.setState({ drafts: {} });
    mem["tf.dispatch.taskLists"] = lists ?? "";
    mem["tf.dispatch.taken"] = taken ?? "";
    await useTaskLists.persist.rehydrate();
    await useTaken.persist.rehydrate();
    expect(texts()).toEqual(["Fix login", "Dark mode"]);
    expect(Object.keys(useTaken.getState().drafts)).toEqual(["draft"]);
    draftSent("draft", takenIn("draft", "Fix login").taken, "e1");
    expect(items()[0]?.entry).toBe("e1");
  });

  test("what is saved is bounded, and what is read back is checked", () => {
    const list = (n: number, at: number): TaskList => ({ items: Array.from({ length: n }, (_, i) => ({ id: `${at}-${i}`, text: "x".repeat(MAX_LIST_CHARS / 100) })), at });
    // The newest lists while they fit: one too big for what is left is skipped, an older smaller one still saved.
    expect(Object.keys(savedLists({ old: list(10, 1), mid: list(60, 2), new: list(60, 3) })).sort()).toEqual(["new", "old"]);
    expect(
      readLists({
        lists: {
          a: { items: [{ id: 1, text: "no id" }], at: 1 },
          b: null,
          c: { items: [{ id: "c1", text: "sent when?", sent: "yesterday" }], at: 2 },
          d: { items: [{ id: "d1", text: "fine", sent: 5, entry: "e" }, { id: "d2", text: "  " }], at: 3 },
          e: { items: [{ id: "e1", text: "no time" }] },
        },
      }),
    ).toEqual({ d: { items: [{ id: "d1", text: "fine", sent: 5, entry: "e" }], at: 3 } });
    expect(readLists(null)).toEqual({});
  });
});
