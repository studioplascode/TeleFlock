import { describe, expect, test } from "bun:test";
import { noticeRank, trayLayout } from "./notice";

describe("notice tray", () => {
  const ranks = {
    "demo": noticeRank("demo"),
    "setup:forge": noticeRank("setup", 0),
    "accounts:lab": noticeRank("accounts", 2),
    "person:studio": noticeRank("person", 1),
  };

  test("the phone's one line shows the most urgent kind first, then the earlier host", () => {
    expect(trayLayout(ranks, 1)).toEqual({ rows: [], line: "person:studio", more: 3 });
    const { "person:studio": _, ...rest } = ranks;
    expect(trayLayout(rest, 1)).toEqual({ rows: [], line: "accounts:lab", more: 2 });
    expect(trayLayout({ "person:b": noticeRank("person", 1), "person:a": noticeRank("person", 4) }, 1)).toEqual({ rows: [], line: "person:b", more: 1 });
  });

  test("with room for two, both are rows; from the third on the second is the line", () => {
    const { demo, "setup:forge": setup } = ranks;
    expect(trayLayout({ demo }, 2)).toEqual({ rows: ["demo"], line: undefined, more: 0 });
    expect(trayLayout({ demo, "setup:forge": setup }, 2)).toEqual({ rows: ["setup:forge", "demo"], line: undefined, more: 0 });
    expect(trayLayout(ranks, 2)).toEqual({ rows: ["person:studio"], line: "accounts:lab", more: 2 });
  });

  test("a kind outranks any host position", () => {
    // what only the person can fix, then what keeps an online host from working
    expect(noticeRank("person", 999)).toBeLessThan(noticeRank("herdr", 0));
    expect(noticeRank("herdr", 999)).toBeLessThan(noticeRank("accounts", 0));
    // hosts that are off are no news beside those, but come before a host's setup and housekeeping
    expect(noticeRank("disk", 999)).toBeLessThan(noticeRank("away", 0));
    expect(noticeRank("away", 999)).toBeLessThan(noticeRank("setup", 0));
    expect(noticeRank("setup", 999)).toBeLessThan(noticeRank("shells", 0));
    expect(noticeRank("shells", 999)).toBeLessThan(noticeRank("demo", 0));
  });

  test("one notice has nothing more; none has no line", () => {
    expect(trayLayout({ demo: noticeRank("demo") }, 1)).toEqual({ rows: [], line: "demo", more: 0 });
    expect(trayLayout({}, 1)).toEqual({ rows: [], line: undefined, more: 0 });
    expect(trayLayout({}, 2)).toEqual({ rows: [], line: undefined, more: 0 });
  });
});
