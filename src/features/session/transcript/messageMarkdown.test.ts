import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "@/core/gen";
import { type AgentText as AssistantItem, carriesCopy, messageMarkdown, type MessageSource } from "./messageMarkdown";

const text = (id: string, body: string, over: Partial<AssistantItem> = {}) => ({ kind: "assistant", id, at: 2, text: body, streaming: false, ...over }) as AssistantItem;
const tool = (id: string) => ({ kind: "tool", id, at: 3, callId: id, tool: "bash", title: "go test ./...", args: {}, status: "ok", truncated: false }) as unknown as TranscriptItem;
const thinking = (id: string) => ({ kind: "thinking", id, at: 3, text: "Checking.", streaming: false, redacted: false }) as unknown as TranscriptItem;

const source = (rows: TranscriptItem[]): MessageSource => {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return { itemOf: (id) => byId.get(id), items: () => rows };
};

describe("copying a message as Markdown", () => {
  test("a single text block is copied as it is", () => {
    const a = text("a100.0", "## Plan\n\n- one\n- two");
    expect(messageMarkdown([a], a)).toBe("## Plan\n\n- one\n- two");
  });

  test("text blocks with tool calls and thinking between join with a blank line", () => {
    const rows = [text("a100.0", "Let me look.\n"), thinking("a100.1"), tool("t:call_1"), text("a100.3", "Found it:\n\n```ts\nconst x = 1;\n```"), tool("t:call_2"), text("a100.5", "Done.")];
    const expected = "Let me look.\n\nFound it:\n\n```ts\nconst x = 1;\n```\n\nDone.";
    // whichever block it is asked from
    for (const row of [rows[0], rows[3], rows[5]]) expect(messageMarkdown(rows, row as AssistantItem)).toBe(expected);
  });

  test("another message's text is not part of it", () => {
    const rows = [text("a100.0", "First."), tool("t:1"), text("a200.0", "Second."), text("a200.1", "Third.")];
    expect(messageMarkdown(rows, rows[0] as AssistantItem)).toBe("First.");
    expect(messageMarkdown(rows, rows[2] as AssistantItem)).toBe("Second.\n\nThird.");
  });

  test("a streaming message gives what has arrived", () => {
    const rows = [text("a100.0", "Reading the file.", { streaming: false }), tool("t:1"), text("a100.2", "Now the te", { streaming: true })];
    expect(messageMarkdown(rows, rows[2] as AssistantItem)).toBe("Reading the file.\n\nNow the te");
  });

  test("blank blocks and surrounding blank lines are dropped, inner indentation is kept", () => {
    const rows = [text("a100.0", "\n\n    indented code\n\nafter\n\n"), text("a100.1", "  \n"), text("a100.2", "Last.")];
    expect(messageMarkdown(rows, rows[0] as AssistantItem)).toBe("    indented code\n\nafter\n\nLast.");
  });

  test("a row without a message id is a message of its own", () => {
    const rows = [text("sub-n3", "Checked `x`."), text("sub-a", "Result: done.")];
    expect(messageMarkdown(rows, rows[0] as AssistantItem)).toBe("Checked `x`.");
    expect(messageMarkdown(rows, rows[1] as AssistantItem)).toBe("Result: done.");
  });

  test("a message with no text copies nothing", () => {
    const err = text("a100.e", "", { stopReason: "error", error: "429" });
    expect(messageMarkdown([err], err)).toBe("");
  });
});

describe("the row that carries the copy button", () => {
  test("the first text row of a message, not the later ones", () => {
    const rows = [thinking("a100.0"), text("a100.1", "One."), tool("t:1"), text("a100.3", "Two.")];
    const src = source(rows);
    expect(carriesCopy(src.itemOf, rows[1] as AssistantItem)).toBe(true);
    expect(carriesCopy(src.itemOf, rows[3] as AssistantItem)).toBe(false);
  });

  test("each message has one", () => {
    const rows = [text("a100.0", "One."), text("a100.1", "More."), text("a200.0", "Next.")];
    const src = source(rows);
    expect(rows.map((r) => carriesCopy(src.itemOf, r as AssistantItem))).toEqual([true, false, true]);
  });

  test("a streaming row still empty and an error-only row have none", () => {
    const empty = text("a100.0", "", { streaming: true });
    const err = text("a100.e", "", { error: "boom", stopReason: "error" });
    const src = source([empty, err]);
    expect(carriesCopy(src.itemOf, empty)).toBe(false);
    expect(carriesCopy(src.itemOf, err)).toBe(false);
  });

  test("an earlier block that is blank does not take it", () => {
    const rows = [text("a100.0", "  "), text("a100.1", "Hi.")];
    expect(carriesCopy(source(rows).itemOf, rows[1] as AssistantItem)).toBe(true);
  });

  test("rows with other ids carry their own", () => {
    const a = text("sub-n3", "Checked.");
    expect(carriesCopy(source([a]).itemOf, a)).toBe(true);
  });
});
