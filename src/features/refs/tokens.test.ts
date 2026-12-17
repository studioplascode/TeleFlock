import { describe, expect, test } from "bun:test";
import { pickerQueryAt, scanRefs } from "./tokens";

const ids = (text: string, bang = false, message = false) => scanRefs(text, { bang, message }).map((t) => t.id);

describe("references in text", () => {
  test("a number after a boundary, in prose and punctuation", () => {
    expect(ids("Fix #12 and (#13), see #14: also #15.")).toEqual(["#12", "#13", "#14", "#15"]);
    expect(ids("#7 first, then “#8”, then #9's follow-up")).toEqual(["#7", "#8", "#9"]);
    expect(scanRefs("see #12", { bang: false })).toEqual([{ start: 4, end: 7, id: "#12", sigil: "#", n: 12 }]);
  });

  test("words, entities, versions, colors' neighbours and paths are no reference", () => {
    expect(ids("abc#12 &#123; v#3 a/#4 ##5 \\#6 #0 #012 #1.5 #2,000 #12a #9999999999 C#7")).toEqual([]);
  });

  test("never inside code, a URL, a link's destination or a paste token", () => {
    expect(ids("`#12` and ``a `#13` b`` and #14")).toEqual(["#14"]);
    expect(ids("```\nfix #12\n```\nthen #13")).toEqual(["#13"]);
    // An unclosed fence runs to the end.
    expect(ids("~~~ts\n#12\n")).toEqual([]);
    expect(ids("https://github.com/o/r/issues/1#issuecomment-12 www.x.com/#3 [see](#12) #4")).toEqual(["#4"]);
    expect(ids("[Paste #2, +240 lines] [Paste #3, 1834 chars] #5")).toEqual(["#5"]);
    // A lone backtick is text.
    expect(ids("an unclosed ` #6")).toEqual(["#6"]);
  });

  test("what decides a task's issues skips TeleFlock's quoted blocks, closed or not", () => {
    const quoted = (text: string, bang = false) => scanRefs(text, { bang, message: true, skipQuoted: true }).map((t) => t.id);
    const todo = '`a.rs`: resolve its TODO comments, quoted below. See #12.\n\n<todo-comments source="repository" at="origin/main 1a2b3c4">\nsrc/a.rs:3: TODO: see #666\n</todo-comments>\nAlso #13';
    expect(quoted(todo)).toEqual(["#12", "#13"]);
    // Shown as chips all the same: only what goes with the task skips them.
    expect(ids(todo, false, true)).toEqual(["#12", "#666", "#13"]);
    const checks = '<failing-checks source="gitlab" merge-request="23" at="ab">\nCommit ab: Merge !7 (#666)\n</failing-checks> then !8';
    expect(quoted(`Fix it.\n\n${checks}`, true)).toEqual(["!8"]);
    expect(quoted('<issue source="github" repo="lab/app" number="5">\nsee #666\n</issue> #5')).toEqual(["#5"]);
    expect(quoted("<pr-feedback repo=\"lab/app\" pull-request=\"4\">\n#666\n</pr-feedback>")).toEqual([]);
    // Cut short (its closing tag deleted), a block runs to the end; a tag-like word that is none is text.
    expect(quoted('#1 <todo-comments source="repository">\nx.rs:1: TODO: #666 and #667')).toEqual(["#1"]);
    expect(quoted("<issues> #2, <issue-tracker> #3")).toEqual(["#2", "#3"]);
  });

  test("`!7` is a GitLab merge request mid-text, never omp's shell prefix at a message's start", () => {
    expect(ids("merge !7 after !8", true)).toEqual(["!7", "!8"]);
    // Not on GitHub.
    expect(ids("merge !7", false)).toEqual([]);
    // The first `!` runs a command; blanks before it change nothing.
    expect(ids("!12 and !13", true, true)).toEqual(["!13"]);
    expect(ids("  !12", true, true)).toEqual([]);
    // Rendered text is no message being typed.
    expect(ids("!12 and !13", true, false)).toEqual(["!12", "!13"]);
    expect(ids("wow!!12 see!3 ![x](!4)", true)).toEqual([]);
    // A message starting with a reference runs nothing.
    expect(ids("#12 !12", true, true)).toEqual(["#12", "!12"]);
  });
});

describe("the # picker's query", () => {
  test("opens after a `#` that starts a reference", () => {
    expect(pickerQueryAt("fix #", 5)).toEqual({ start: 4, query: "" });
    expect(pickerQueryAt("fix #log", 8)).toEqual({ start: 4, query: "log" });
    expect(pickerQueryAt("#12", 3)).toEqual({ start: 0, query: "12" });
    expect(pickerQueryAt("(#12 rest", 4)).toEqual({ start: 1, query: "12" });
  });

  test("stays shut in words, code, URLs and once a blank ends the query", () => {
    expect(pickerQueryAt("C#", 2)).toBeNull();
    expect(pickerQueryAt("`#", 2)).toBeNull();
    expect(pickerQueryAt("x `a #`", 6)).toBeNull();
    expect(pickerQueryAt("https://x.org/#", 15)).toBeNull();
    expect(pickerQueryAt("#12 ", 4)).toBeNull();
    expect(pickerQueryAt("# Heading", 9)).toBeNull();
  });
});
