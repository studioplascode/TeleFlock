import { describe, expect, test } from "bun:test";
import { type Block, definedTags, type Inline, parseBlocks, parseInline, streamingShown, type TreeNode } from "./parse";

const maths = (src: string) => parseInline(src).filter((n): n is Extract<Inline, { t: "math" }> => n.t === "math");
const text = (src: string) =>
  parseInline(src)
    .map((n) => (n.t === "text" ? n.v : n.t === "math" ? `«${n.tex}»` : ""))
    .join("");

describe("inline math", () => {
  test("dollar pairs, \\(…\\) and inline $$ are math", () => {
    expect(maths("the area is $\\pi r^2$ here")).toEqual([{ t: "math", tex: "\\pi r^2", display: false }]);
    expect(maths("so \\(a^2+b^2=c^2\\) holds")).toEqual([{ t: "math", tex: "a^2+b^2=c^2", display: false }]);
    expect(maths("see $$E=mc^2$$ now")).toEqual([{ t: "math", tex: "E=mc^2", display: true }]);
    expect(maths("$1$ and $x_{n}$")).toHaveLength(2);
  });

  test("prices stay text", () => {
    for (const s of ["It costs $5 and $10 each.", "Total: $5 + $3 = $8", "from $5-$10", "$5.00/$10.00 per seat", "between $100 and $200 a month", "US$5 or US$10", "five bucks: $5"]) {
      expect(maths(s)).toEqual([]);
    }
    expect(text("costs $5 and $10")).toBe("costs $5 and $10");
  });

  test("prose between dollars and shell variables stay text", () => {
    expect(maths("I paid $5 and got 5$")).toEqual([]);
    expect(maths("use $HOME/$USER here")).toEqual([]);
    expect(maths("export $HOME and $PATH")).toEqual([]);
    expect(maths("echo $VAR1 or $VAR2")).toEqual([]);
  });

  test("a price before real math doesn't swallow it", () => {
    expect(text("pay $5, then $x^2$ appears")).toBe("pay $5, then «x^2» appears");
  });

  test("an escaped dollar is a dollar, not math", () => {
    expect(maths("\\$5 and \\$10")).toEqual([]);
    expect(text("\\$5 and \\$10")).toBe("$5 and $10");
  });

  test("code spans keep their dollars", () => {
    expect(maths("run `echo $x$y` and `$HOME`")).toEqual([]);
  });

  test("unclosed math while streaming is plain text until it closes", () => {
    expect(maths("the value $x^2")).toEqual([]);
    expect(maths("the value \\(x^2")).toEqual([]);
    expect(maths("the value $x^2$")).toHaveLength(1);
  });

  test("an escaped dollar inside math doesn't close it", () => {
    expect(maths("$a \\$ b$")).toEqual([{ t: "math", tex: "a \\$ b", display: false }]);
  });
});

const kinds = (blocks: Block[]) => blocks.map((b) => b.t);

describe("display math blocks", () => {
  test("one-line and multi-line forms", () => {
    expect(parseBlocks("$$ x^2 $$")).toEqual([{ t: "math", src: "$$ x^2 $$", tex: "x^2", open: false }]);
    expect(parseBlocks("\\[ y \\]")).toMatchObject([{ t: "math", tex: "y", open: false }]);
    expect(parseBlocks("Intro:\n$$\n\\int_0^1 x\\,dx\n= \\tfrac12\n$$\nafter")).toMatchObject([{ t: "p" }, { t: "math", tex: "\\int_0^1 x\\,dx\n= \\tfrac12", open: false }, { t: "p", text: "after" }]);
    expect(parseBlocks("\\[\na\n\\]")).toMatchObject([{ t: "math", tex: "a" }]);
  });

  test("a bare delimiter still waiting for its math is an open block while streaming", () => {
    expect(parseBlocks("$$\nx =")).toMatchObject([{ t: "math", open: true, tex: "x =" }]);
    expect(parseBlocks("$$")).toMatchObject([{ t: "math", open: true }]);
    expect(parseBlocks("$$\nx = 1\n$$")).toMatchObject([{ t: "math", open: false }]);
  });

  test("a blank line before any closer means it was never math", () => {
    expect(kinds(parseBlocks("$$\nnot math\n\nnext paragraph"))).toEqual(["p", "p"]);
    expect(kinds(parseBlocks("$$ is the shell's pid\n\nnext"))).toEqual(["p", "p"]);
    expect(kinds(parseBlocks("$$ is the shell's pid"))).toEqual(["p"]);
  });

  test("delimiters that never close don't hide a later pair", () => {
    expect(parseBlocks("\\[\n\\[\nx\n\n\\[\ny\n\\]")).toMatchObject([{ t: "p" }, { t: "p" }, { t: "math", tex: "y", open: false }]);
    expect(parseBlocks("$$ a\n- i\n$$\n$$\nz\n$$")).toMatchObject([{ t: "math", tex: "a\n- i" }, { t: "math", tex: "z" }]);
  });

  test("a delimiter alone ends a paragraph without a blank line", () => {
    expect(kinds(parseBlocks("so we get\n$$\nx\n$$"))).toEqual(["p", "math"]);
  });

  test("math inside list items and quotes", () => {
    expect(JSON.stringify(parseBlocks("- item\n  $$\n  x\n  $$"))).toContain('"t":"math"');
    expect(JSON.stringify(parseBlocks("> $$ z $$"))).toContain('"t":"math"');
  });

  test("fences with dollars stay code", () => {
    const blocks = parseBlocks("```sh\n$$\necho hi\n$$\n```");
    expect(blocks).toMatchObject([{ t: "code", lang: "sh", open: false }]);
  });
});

describe("fences while streaming", () => {
  test("a mermaid fence is open until its closing line arrives", () => {
    expect(parseBlocks("```mermaid\ngraph TD\n  A-->B")).toMatchObject([{ t: "code", lang: "mermaid", open: true }]);
    expect(parseBlocks("```mermaid\ngraph TD\n  A-->B\n``")).toMatchObject([{ t: "code", lang: "mermaid", open: true }]);
    expect(parseBlocks("```mermaid\ngraph TD\n  A-->B\n```")).toMatchObject([{ t: "code", lang: "mermaid", open: false, code: "graph TD\n  A-->B" }]);
  });

  test("text after the closed fence is a separate block", () => {
    const blocks = parseBlocks("```svg\n<svg/>\n```\nDone.");
    expect(kinds(blocks)).toEqual(["code", "p"]);
  });
});

const t = (v: string): Inline => ({ t: "text", v });
const code = (v: string): Inline => ({ t: "code", v });
const em = (...c: Inline[]): Inline => ({ t: "em", c });
const strong = (...c: Inline[]): Inline => ({ t: "strong", c });
const del = (...c: Inline[]): Inline => ({ t: "del", c });
const link = (href: string, ...c: Inline[]): Inline => ({ t: "link", href, c });
const br: Inline = { t: "br" };

describe("omp references", () => {
  test("`$$IMG1$$` and its kin are references, not display math; anything else between `$$` stays math", () => {
    expect(parseInline("compare $$IMG1$$ with $$IMG12$$, key $$SEC2$$")).toEqual([
      { t: "text", v: "compare " },
      { t: "ref", kind: "IMG", n: 1 },
      { t: "text", v: " with " },
      { t: "ref", kind: "IMG", n: 12 },
      { t: "text", v: ", key " },
      { t: "ref", kind: "SEC", n: 2 },
    ]);
    expect(maths("see $$X1$$ and $$x^2$$")).toEqual([
      { t: "math", tex: "X1", display: true },
      { t: "math", tex: "x^2", display: true },
    ]);
    expect(parseInline("`$$VID1$$`")).toEqual([{ t: "code", v: "$$VID1$$" }]);
  });

  test("omp's keyed secret placeholders are secret chips, as omp draws them; a wire reference omp doesn't resolve is one too", () => {
    expect(parseInline("logged in with $$TFREGISTRYTOKEN_K3J9X0PQ2ZA1:M$$, then $$0AB1C2D3E4F5$$ and $$IMG0$$.")).toEqual([
      { t: "text", v: "logged in with " },
      { t: "secret", token: "$$TFREGISTRYTOKEN_K3J9X0PQ2ZA1:M$$", name: "TFREGISTRYTOKEN" },
      { t: "text", v: ", then " },
      { t: "secret", token: "$$0AB1C2D3E4F5$$" },
      { t: "text", v: " and " },
      { t: "secret", token: "$$IMG0$$" },
      { t: "text", v: "." },
    ]);
  });

  test("a line opening with a reference or a secret placeholder is prose, not a display-math block", () => {
    const [p, ...rest] = parseBlocks("$$IMG1$$ and $$IMG2$$ show the same chart.\n\n$$E=mc^2$$");
    expect(p?.t).toBe("p");
    expect(rest.map((b) => b.t)).toEqual(["math"]);
    expect(parseBlocks("$$TFREGISTRYTOKEN_K3J9X0PQ2ZA1:M$$ is set.").map((b) => b.t)).toEqual(["p"]);
  });
});

describe("inline markup", () => {
  test("strong, emphasis, strike and code nest as written", () => {
    expect(parseInline("a **b *c* d** and ~~e~~ and `f`")).toEqual([t("a "), strong(t("b "), em(t("c")), t(" d")), t(" and "), del(t("e")), t(" and "), code("f")]);
    // five levels: bold, italic, strike, link, code
    expect(parseInline("**a *b ~~c [d `e` f](u)~~ g* h**")).toEqual([strong(t("a "), em(t("b "), del(t("c "), link("u", t("d "), code("e"), t(" f"))), t(" g")), t(" h"))]);
  });

  test("an underscore needs a word boundary, and spaced stars are text", () => {
    expect(parseInline("snake_case_name, _real_ emphasis, __bold__ and 2 * 3 * 4")).toEqual([t("snake_case_name, "), em(t("real")), t(" emphasis, "), strong(t("bold")), t(" and 2 * 3 * 4")]);
  });

  test("==text== is a highlight (an ask form's <mark>); comparisons and spaced pairs stay text", () => {
    const mark = (...c: Inline[]): Inline => ({ t: "mark", c });
    expect(parseInline("the ==new **login**== page")).toEqual([t("the "), mark(t("new "), strong(t("login"))), t(" page")]);
    expect(parseInline("if a == b and c == d, === e, \\==f==")).toEqual([t("if a == b and c == d, === e, ==f==")]);
    expect(parseInline("x ==y == z")).toEqual([t("x ==y == z")]);
  });

  test("links with a title, autolinks and bare URLs", () => {
    expect(parseInline('[docs](https://x.dev/a?b=1 "Title") and <https://auto.link/x> and https://bare.url/p. (see http://localhost:3000/app)')).toEqual([
      link("https://x.dev/a?b=1", t("docs")),
      t(" and "),
      link("https://auto.link/x", t("https://auto.link/x")),
      t(" and "),
      link("https://bare.url/p", t("https://bare.url/p")),
      t(". (see "),
      link("http://localhost:3000/app", t("http://localhost:3000/app")),
      t(")"),
    ]);
    expect(parseInline("[**bold** link](u)")).toEqual([link("u", strong(t("bold")), t(" link"))]);
    expect(parseInline("![alt text](./pic.png) and ![](data:image/png;base64,AAAA)")).toEqual([{ t: "image", alt: "alt text", src: "./pic.png" }, t(" and "), { t: "image", alt: "", src: "data:image/png;base64,AAAA" }]);
  });

  test("an <img> is a picture: its source, alt text and size, in any order and quoting", () => {
    const img = (raw: string, rest: object) => ({ t: "image" as const, alt: "", raw, ...rest });
    const pasted = '<img width="1080" height="2400" alt="Settings &amp; more" src="https://x.dev/a?b=1&amp;c=2" />';
    expect(parseInline(`Before ${pasted} after`)).toEqual([t("Before "), img(pasted, { alt: "Settings & more", src: "https://x.dev/a?b=1&c=2", width: 1080, height: 2400 }), t(" after")]);
    for (const [raw, rest] of [
      ["<img src=a.png>", { src: "a.png" }],
      ["<IMG\n  SRC='a.png'\n  align=right\n  width=50%>", { src: "a.png", width: "50%" }],
      ['<img alt="a > b" src="a.png" height="20px" data-x>', { src: "a.png", alt: "a > b", height: 20 }],
      ['<img src="a.png" width="auto" height="0"/>', { src: "a.png" }],
    ] as const) {
      expect(parseInline(raw)).toEqual([img(raw, rest)]);
    }
    // no source, never closed, another word: text, as other HTML is
    for (const s of ["<img alt=\"x\">", "<img src=\"a.png\" and more", "<img src=\"a <b> c", "<imgs src=a.png>", "<image src=a.png>"]) expect(parseInline(s)).toEqual([t(s)]);
  });

  test("a picture may be a link's text, and GitLab writes its size after it", () => {
    const image = (alt: string, src: string) => ({ t: "image" as const, alt, src });
    expect(parseInline("[![CI](ci.svg)](https://x.dev/ci) end")).toEqual([link("https://x.dev/ci", image("CI", "ci.svg")), t(" end")]);
    expect(parseInline('[![CI](ci.svg "t")](https://x.dev "CI") [![a](b)] [![x')).toEqual([link("https://x.dev", image("CI", "ci.svg")), t(" ["), image("a", "b"), t("] [![x")]);
    expect(parseInline('[<img alt="a" src="b">](c)')).toEqual([link("c", { ...image("a", "b"), raw: '<img alt="a" src="b">' })]);
    expect(parseInline("![a](/uploads/x/a.png){width=600 height=400} ![b](b.png){width=75%} ![c](c.png){.big}")).toEqual([
      { ...image("a", "/uploads/x/a.png"), width: 600, height: 400 },
      t(" "),
      { ...image("b", "b.png"), width: "75%" },
      t(" "),
      image("c", "c.png"),
      t("{.big}"),
    ]);
  });

  test("escapes, soft breaks and hard breaks", () => {
    expect(parseInline("a\\*b\\_c \\\\ d \\q")).toEqual([t("a*b_c \\ d \\q")]);
    // an escaped `_` or `*` inside emphasis is text, never its end; an escaped backslash before one isn't an escape
    expect(parseInline("_use \\_ or \\* here_ and *x\\* y*")).toEqual([em(t("use _ or * here")), t(" and "), em(t("x* y"))]);
    expect(parseInline("_a\\\\_ b")).toEqual([em(t("a\\")), t(" b")]);
    expect(parseInline("first  \nsecond\\\nthird\nfourth")).toEqual([t("first"), br, t("second"), br, t("third fourth")]);
  });

  test("code spans take longer fences and drop a padding space; an unclosed one runs to the end", () => {
    expect(parseInline("``a ` b`` and ` x ` and `  y  `")).toEqual([code("a ` b"), t(" and "), code("x"), t(" and "), code(" y ")]);
    expect(parseInline("run `npm test")).toEqual([t("run "), code("npm test")]);
  });

  test("openers that find no closer stay text", () => {
    const s = "[not a link] (x) and [a](b c) and 5 * 6 and *unclosed";
    expect(parseInline(s)).toEqual([t(s)]);
    expect(parseInline("a < b and x<y> and <b>html</b>")).toEqual([t("a < b and x<y> and <b>html</b>")]);
  });

  test("openers that never close don't hide the one that does", () => {
    expect(parseInline("[ [ [ ]x [a](u) end")).toEqual([t("[ [ [ ]x "), link("u", t("a")), t(" end")]);
    expect(parseInline("[a](b [a](b [c](d) end")).toEqual([t("[a](b [a](b "), link("d", t("c")), t(" end")]);
    expect(parseInline('[a](b "t" x [a](b "t" x [c](d "e") end')).toEqual([t('[a](b "t" x [a](b "t" x '), link("d", t("c")), t(" end")]);
    expect(parseInline("<http://a b> <http://a b> <https://ok.dev> end")).toEqual([t("<http://a b> <http://a b> "), link("https://ok.dev", t("https://ok.dev")), t(" end")]);
    expect(parseInline("![ ![ ]x ![a](u) end")).toEqual([t("![ ![ ]x "), { t: "image", alt: "a", src: "u" }, t(" end")]);
    expect(parseInline("$a $a $a $x$ end")).toEqual([t("$a $a $a "), { t: "math", tex: "x", display: false }, t(" end")]);
  });
});

describe("block structure", () => {
  test("a heading's closing hashes and blanks are not its text", () => {
    const heads = parseBlocks("# Title\n## Sub ##  \n###   \n#hash\n####### seven\n   ### indented ###\n# a # b\n#\ttab #");
    expect(heads.map((b) => (b.t === "h" ? `${b.level}:${b.text}` : b.t))).toEqual(["1:Title", "2:Sub", "3:", "p", "3:indented", "1:a # b", "1:tab"]);
  });

  test("a table needs a separator row: pipes, colons and blanks around its dashes", () => {
    expect(parseBlocks("| a | b |\n|:--|--:|\n| 1 | 2 `x|y` |\n| 3 \\| 4 | five |")).toMatchObject([
      { t: "table", head: ["a", "b"], align: ["left", "right"], rows: [["1", "2 `x|y`"], ["3 | 4", "five"]] },
    ]);
    for (const sep of ["- | -", "---|---", "|---|---|", ":-:|--:", "| :--- | --- |", " |-| ", "| - |"]) expect(kinds(parseBlocks(`a | b\n${sep}\nx | y`))).toEqual(["table"]);
    for (const sep of ["- - -", "||", "|", "| : |", "-- x"]) expect(kinds(parseBlocks(`a | b\n${sep}\nx | y`))).not.toContain("table");
  });

  test("a thematic break is three marks of one kind with blanks between, after at most three spaces", () => {
    expect(kinds(parseBlocks("---\n***\n_ _ _\n- - -"))).toEqual(["hr", "hr", "hr", "hr"]);
    expect(kinds(parseBlocks("    ---\n--\n-*-"))).toEqual(["p"]);
  });

  test("nested lists and quotes", () => {
    const [list, quote] = parseBlocks("- a\n  - b\n    - c\n  - d\n\n> q\n> > r");
    expect(list).toMatchObject({
      t: "list",
      items: [{ blocks: [{ t: "p", text: "a" }, { t: "list", items: [{ blocks: [{ text: "b" }, { t: "list", items: [{ blocks: [{ text: "c" }] }] }] }, { blocks: [{ text: "d" }] }] }] }],
    });
    expect(quote).toMatchObject({ t: "quote", blocks: [{ t: "p", text: "q" }, { t: "quote", blocks: [{ t: "p", text: "r" }] }] });
  });

  test("a list item's continuation lines lose its content indent, no more: nested lists and code keep theirs", () => {
    expect(parseBlocks("1. one\n   - sub\n2. two")).toMatchObject([{ t: "list", ordered: true, items: [{ blocks: [{ text: "one" }, { t: "list", ordered: false }] }, { blocks: [{ text: "two" }] }] }]);
    expect(parseBlocks("- code:\n  ```py\n  if x:\n      y()\n  ```")).toMatchObject([{ t: "list", items: [{ blocks: [{ t: "p" }, { t: "code", code: "if x:\n    y()" }] }] }]);
  });

  test("U+2028 is an ordinary character, not the end of a line", () => {
    expect(kinds(parseBlocks("- a\u2028b\n\n```ts\u2028x\ncode\n```"))).toEqual(["list", "code"]);
  });

  test("containers nested past any real depth end as text instead of recursing once per marker", () => {
    const depthOf = (blocks: Block[]): number =>
      Math.max(0, ...blocks.map((b) => (b.t === "quote" ? 1 + depthOf(b.blocks) : b.t === "list" ? 1 + Math.max(0, ...b.items.map((i) => depthOf(i.blocks))) : 0)));
    for (const marker of ["> ", "- ", "1. "]) {
      const blocks = parseBlocks(`${marker.repeat(100_000)}deep`);
      expect(depthOf(blocks)).toBeGreaterThanOrEqual(8);
      expect(JSON.stringify(blocks)).toContain("deep");
    }
  });

  test("markup nested past any real depth ends as text instead of recursing once per opener", () => {
    const s = `${"_a ".repeat(50_000)}${"_".repeat(150_000)}`;
    expect(JSON.stringify(parseInline(s))).toContain("_a");
    expect(parseInline("**a *b ~~c [d `e` f](u)~~ g* h**")).toHaveLength(1);
  });
});

/** The text of every paragraph in `blocks`, rich blocks' bodies included. */
function paragraphs(blocks: Block[]): string[] {
  const out: string[] = [];
  const nodes = (list: TreeNode[]) => {
    for (const n of list) {
      out.push(n.label);
      walk(n.blocks);
      nodes(n.children);
    }
  };
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (b.t === "p") out.push(b.text);
      else if (b.t === "quote" || b.t === "callout" || b.t === "fold" || b.t === "div") walk(b.blocks);
      else if (b.t === "list") for (const item of b.items) walk(item.blocks);
      else if (b.t === "group") for (const p of b.panels) walk(p.blocks);
      else if (b.t === "steps") for (const s of b.items) walk(s.blocks);
      else if (b.t === "stats") for (const s of b.tiles) out.push(s.value, s.label);
      else if (b.t === "tree") nodes(b.nodes);
    }
  };
  walk(blocks);
  return out;
}

/** Block kinds, a rich block's name and its body's kinds in brackets: `note(p,list)`, `tabs[A(p)|B(code)]`. */
function outline(blocks: Block[]): string {
  return blocks
    .map((b) => {
      switch (b.t) {
        case "callout":
          return `${b.kind}(${outline(b.blocks)})`;
        case "fold":
          return `fold(${outline(b.blocks)})`;
        case "div":
          return `${b.name}(${outline(b.blocks)})`;
        case "group":
          return `${b.kind}[${b.panels.map((p) => `${p.title}(${outline(p.blocks)})`).join("|")}]`;
        case "quote":
          return `quote(${outline(b.blocks)})`;
        default:
          return b.t;
      }
    })
    .join(",");
}

describe("omp's rich blocks: `:::name Title` … `:::`", () => {
  test("the reported case: `:::stats` is a block of tiles, and its closer never glues onto the last item", () => {
    const blocks = parseBlocks("The bundle after the split:\n\n:::stats\n- 412 kB → 298 kB · bundle\n- 12 · files changed\n:::\nDone.");
    expect(outline(blocks)).toBe("p,stats(stats),p");
    expect(blocks[1]).toMatchObject({ t: "div", name: "stats", closed: true, blocks: [{ t: "stats", tiles: [{ value: "298 kB", before: "412 kB", label: "bundle" }, { value: "12", label: "files changed" }] }] });
    expect(paragraphs(blocks).filter((s) => s.includes(":::"))).toEqual([]);
    // A list and a paragraph end at a `:::` line, also one that closes nothing (dropped, never shown).
    expect(outline(parseBlocks("- a\n- b\n:::\nafter"))).toBe("list,p");
    expect(paragraphs(parseBlocks("- a\n- b\n:::\nafter"))).toEqual(["a", "b", "after"]);
    expect(outline(parseBlocks("Intro:\n:::note\nx\n:::"))).toBe("p,note(p)");
  });

  test("callouts: each name and alias (any case), a title with `[…]` taken off, any Markdown in the body", () => {
    const names: [string, string][] = [
      ["note", "note"],
      ["info", "note"],
      ["tip", "tip"],
      ["hint", "tip"],
      ["important", "important"],
      ["warning", "warning"],
      ["warn", "warning"],
      ["caution", "caution"],
      ["danger", "caution"],
      ["error", "caution"],
      ["insight", "insight"],
      ["NOTE", "note"],
      ["Warning", "warning"],
    ];
    for (const [name, kind] of names) {
      expect(parseBlocks(`:::${name} [Heads up]\n- **a**\n\n\`\`\`ts\nx\n\`\`\`\n:::`)).toMatchObject([{ t: "callout", kind, title: "Heads up", closed: true, blocks: [{ t: "list" }, { t: "code", lang: "ts", code: "x" }] }]);
    }
    expect(parseBlocks("::: tip Shorter build\nbody\n:::")).toMatchObject([{ t: "callout", kind: "tip", title: "Shorter build" }]);
    expect(parseBlocks(":::warning[Data loss]\nbody\n:::")).toMatchObject([{ t: "callout", kind: "warning", title: "Data loss" }]);
    expect(parseBlocks(":::note\n:::")).toMatchObject([{ t: "callout", kind: "note", title: "", blocks: [], closed: true }]);
    // Not an opener: a name glued to other text, a digit, more than three spaces before it.
    for (const line of [":::note:", ":::5", "    :::note", "::note", "::: {.note}"]) expect(parseBlocks(line).map((b) => b.t)).toEqual(["p"]);
  });

  test("a fold: `details` and its alias `fold`, the title as its summary", () => {
    expect(parseBlocks(":::details Full test log\n```\nok 1\n```\n:::")).toMatchObject([{ t: "fold", title: "Full test log", expanded: false, closed: true, blocks: [{ t: "code" }] }]);
    expect(parseBlocks(":::fold\nx\n:::")).toMatchObject([{ t: "fold", title: "", blocks: [{ t: "p", text: "x" }] }]);
  });

  test("groups: tabs of `tab`, columns of `column`, cards (`grid`) of `card`; blocks before the first member and after a member join its panel", () => {
    expect(parseBlocks("::::tabs Install\n:::tab npm\n`npm i x`\n:::\n:::tab [bun]\n`bun add x`\n:::\n::::")).toMatchObject([
      { t: "group", kind: "tabs", title: "Install", closed: true, panels: [{ title: "npm", blocks: [{ t: "p" }] }, { title: "bun", blocks: [{ t: "p" }] }] },
    ]);
    expect(outline(parseBlocks("::::columns\nlead\n:::column Before\na\n:::\nbetween\n:::column After\nb\n:::\n::::"))).toBe("columns[Before(p,p,p)|After(p)]");
    expect(paragraphs(parseBlocks("::::columns\nlead\n:::column Before\na\n:::\nbetween\n:::column After\nb\n:::\n::::"))).toEqual(["lead", "a", "between", "b"]);
    expect(outline(parseBlocks("::::grid\n:::card Fast\nx\n:::\n:::card Small\ny\n:::\n::::"))).toBe("cards[Fast(p)|Small(p)]");
    // Each panel keeps its own source: its opener to its closer.
    const [group] = parseBlocks("::::tabs\n:::tab A\na\n:::\n:::tab B\nb\n:::\n::::");
    expect(group?.t === "group" && group.panels.map((p) => p.src)).toEqual([":::tab A\na\n:::", ":::tab B\nb\n:::"]);
    // A member of another group inside one forms its own; a group without members shows its body.
    expect(outline(parseBlocks("::::tabs\n:::tab A\n:::card C\nc\n:::\n:::\n::::"))).toBe("tabs[A(cards[C(p)])]");
    expect(outline(parseBlocks(":::columns\njust text\n:::"))).toBe("columns(p)");
  });

  test("consecutive sibling `tab`, `column` or `card` blocks outside a group form one; anything but blank lines between them splits it", () => {
    expect(outline(parseBlocks(":::tab A\na\n:::\n\n:::tab B\nb\n:::\n\nafter"))).toBe("tabs[A(p)|B(p)],p");
    expect(outline(parseBlocks(":::column L\nl\n:::\ntext\n:::column R\nr\n:::"))).toBe("columns[L(p)],p,columns[R(p)]");
    expect(outline(parseBlocks(":::card Solo\nx\n:::"))).toBe("cards[Solo(p)]");
    expect(outline(parseBlocks(":::tab A\na\n:::\n:::card B\nb\n:::"))).toBe("tabs[A(p)],cards[B(p)]");
    // An unclosed member takes the rest: nothing after it can join.
    expect(outline(parseBlocks(":::tab A\na\n\n:::tab B\nb"))).toBe("tabs[A(p,tabs[B(p)])]");
  });

  test("steps (`timeline`): `✓` `✗` `○` (and `✔` `✘` `[x]` `[!]` `[ ]`, task boxes) as statuses, the mark off the text, numbered through the block", () => {
    const [div] = parseBlocks(":::timeline\n- ✓ Reproduced it\n- ✗ First fix\n- ○ Soak test\n- [x] Task box\n- [ ] Open box\n- [!] Broke\n- No mark\n\nThen:\n\n1. ✔ more\n2. ✘ again\n:::");
    expect(div).toMatchObject({ t: "div", name: "steps", blocks: [{ t: "steps", start: 1 }, { t: "p", text: "Then:" }, { t: "steps", start: 8 }] });
    const steps = div?.t === "div" ? div.blocks.flatMap((b) => (b.t === "steps" ? b.items : [])) : [];
    expect(steps.map((s) => s.status)).toEqual(["done", "failed", "pending", "done", "pending", "failed", "pending", "done", "failed"]);
    expect(steps[0]?.blocks).toMatchObject([{ t: "p", text: "Reproduced it" }]);
    expect(steps[6]?.blocks).toMatchObject([{ t: "p", text: "No mark" }]);
    // A mark alone (the rest of the step still streaming in) already counts.
    expect(parseBlocks(":::steps\n- ✓")).toMatchObject([{ blocks: [{ t: "steps", items: [{ status: "done", blocks: [] }] }] }]);
  });

  test("stats (`metrics`): `value · label` and `before → after · label` tiles, with the change in percent", () => {
    const [div] = parseBlocks(
      ":::metrics\n- 412 kB → 298 kB · bundle size\n- 1.9s -> 0.8s · cold start\n- **12** · files\n- 99.9% · uptime · last 30 days\n- 7\n- 0 → 5 · errors\n- v1 → v2 · version\n- 100 → 100.2 · flat\n- 3 →\n- 12 ·\n:::",
    );
    expect(div?.t === "div" && div.blocks[0]?.t === "stats" && div.blocks[0].tiles).toEqual([
      { before: "412 kB", value: "298 kB", label: "bundle size", delta: -28 },
      { before: "1.9s", value: "0.8s", label: "cold start", delta: -58 },
      { value: "**12**", label: "files" },
      { value: "99.9% · uptime", label: "last 30 days" },
      { value: "7", label: "" },
      { before: "0", value: "5", label: "errors" },
      { before: "v1", value: "v2", label: "version" },
      { before: "100", value: "100.2", label: "flat" },
      // Still streaming: the new value and the label have not arrived yet.
      { before: "3", value: "", label: "" },
      { value: "12", label: "" },
    ]);
  });

  test("tree: a nested list's items as nodes; one ending in `/` or with children is a folder", () => {
    const [div] = parseBlocks(":::tree\n- src/\n  - markdown\n    - parse.ts\n  - empty/\n- README.md · *the entry*\n:::");
    const node = (n: TreeNode): unknown => ({ [n.label]: n.dir ? n.children.map(node) : "file" });
    expect(div?.t === "div" && div.blocks[0]?.t === "tree" && div.blocks[0].nodes.map(node)).toEqual([{ "src/": [{ markdown: [{ "parse.ts": "file" }] }, { "empty/": [] }] }, { "README.md · *the entry*": "file" }]);
  });

  test("a name outside the vocabulary shows its title and body; a closer that closes nothing is dropped", () => {
    expect(parseBlocks(":::aside Side note\nbody **text**\n:::\nafter")).toMatchObject([{ t: "div", name: "aside", title: "Side note", blocks: [{ t: "p", text: "body **text**" }], closed: true }, { t: "p", text: "after" }]);
    expect(outline(parseBlocks("text\n:::\n\n:::::\nmore"))).toBe("p,p");
  });
});

describe("rich blocks: closers, nesting, fences, streaming", () => {
  test("a closer closes the innermost block opened with exactly as many colons, else the innermost opened with fewer", () => {
    expect(outline(parseBlocks("::::note\n:::tip\na\n:::\nb\n::::"))).toBe("note(tip(p),p)");
    // The note's own count closes it, though `::::aside` inside is still open.
    expect(outline(parseBlocks(":::note\n::::aside\nx\n:::\ny"))).toBe("note(aside(p)),p");
    // Fewer colons than every block open closes nothing.
    expect(parseBlocks("::::note\n:::::tip\nx\n:::\ny\n::::")).toMatchObject([{ t: "callout", kind: "note", closed: true, blocks: [{ t: "callout", kind: "tip", closed: false, blocks: [{ text: "x" }, { text: "y" }] }] }]);
    expect(parseBlocks("::::note\n:::tip\nx\n::::\nafter")).toMatchObject([{ kind: "note", closed: true, blocks: [{ kind: "tip", closed: false }] }, { t: "p", text: "after" }]);
    // More colons than any closes the innermost (fewer than it): the tip.
    expect(parseBlocks(":::note\n:::tip\nx\n:::::\nafter")).toMatchObject([{ kind: "note", closed: false, blocks: [{ kind: "tip", closed: true }, { t: "p", text: "after" }] }]);
  });

  test("an opener outside the vocabulary nests, so its closer stays its own", () => {
    expect(outline(parseBlocks(":::note\n:::aside\nx\n:::\ny\n:::\nafter"))).toBe("note(aside(p),p),p");
  });

  test("an opener-looking line that is no block where it stands (in a list item) leaves the blocks after it ending as their own closers say", () => {
    // `::::r` is the list item's: `::::` after `:::q` closes `q` (fewer colons), as omp's scan of `q` reads it, though `r` sat open between.
    expect(parseBlocks("::::outer\n- item\n  ::::r\n:::q\n::::\nx\n::::")).toMatchObject([
      { t: "div", name: "outer", closed: true, blocks: [{ t: "list" }, { t: "div", name: "q", blocks: [], closed: true }, { t: "p", text: "x" }] },
    ]);
  });

  test("colon lines inside fenced code are code", () => {
    expect(parseBlocks(":::note\n```md\n:::tip\n:::\n```\n:::")).toMatchObject([{ t: "callout", closed: true, blocks: [{ t: "code", lang: "md", code: ":::tip\n:::", open: false }] }]);
    expect(parseBlocks(":::note\n~~~\n:::\n~~~\n:::")).toMatchObject([{ t: "callout", closed: true, blocks: [{ t: "code", code: ":::" }] }]);
    // A fence still open hides the closer, as while it streams.
    expect(parseBlocks(":::note\n```\ncode\n:::")).toMatchObject([{ t: "callout", closed: false, blocks: [{ t: "code", open: true, code: "code\n:::" }] }]);
  });

  test("an unclosed block runs to the end of its container", () => {
    expect(outline(parseBlocks(":::note\nfirst\n\n- a"))).toBe("note(p,list)");
    expect(outline(parseBlocks("> :::tip\n> in the quote\n\nafter"))).toBe("quote(tip(p)),p");
    const [list] = parseBlocks("- item\n  :::warning\n  careful\n- next");
    expect(list?.t === "list" && list.items.map((i) => outline(i.blocks))).toEqual(["p,warning(p)", "p"]);
  });

  test("streaming: a block shows as what it is once its opener line has ended, never as text first, and keeps its layout", () => {
    /** Each change of the outline over a text arriving a character at a time. */
    const arrival = (doc: string): string[] => {
      const seen: string[] = [];
      for (let n = 1; n <= doc.length; n++) {
        const shape = outline(parseBlocks(streamingShown(doc.slice(0, n))));
        if (seen.at(-1) !== shape) seen.push(shape);
      }
      return seen;
    };
    expect(arrival(":::stats\n- 412 kB → 298 kB · bundle\n- 12 · files\n:::\nDone.")).toEqual(["", "stats()", "stats(stats)", "stats(stats),p"]);
    expect(arrival(":::note Heads up\nRead **this**.\n:::")).toEqual(["", "note()", "note(p)"]);
    expect(arrival(":::tab A\na\n:::\n:::tab B\nb\n:::")).toEqual(["", "tabs[A()]", "tabs[A(p)]", "tabs[A(p)|B()]", "tabs[A(p)|B(p)]"]);
    expect(arrival("> [!WARNING] Careful\n> body")).toEqual(["", "warning()", "warning(p)"]);
    expect(arrival("<details><summary>Log</summary>\nline\n</details>")).toEqual(["", "fold()", "fold(p)"]);
  });

  test("what a streaming text holds back: a last line that may still become an opener, a closer, an alert or a `<details>`", () => {
    for (const tail of [":", ":::", ":::not", ":::tab B", "  :::", ">", "> ", "> [", "> [!NO", "<", "<det", "</details", "<details>", "<details><summary>Lo", "<summary>Log", "-", "  *", "12."]) {
      expect(streamingShown(`a\n${tail}`)).toBe("a\n");
    }
    for (const tail of ["foo", "> quote", "> [x", "<b>bold", "<details><summary>Log</summary>", ":::note\n", "- ✓ step"]) expect(streamingShown(`a\n${tail}`)).toBe(`a\n${tail}`);
    expect(streamingShown(":::")).toBe("");
  });
});

describe("rich blocks: GitHub/Obsidian alerts and HTML `<details>`", () => {
  test("`> [!KIND] Title`: a callout for a callout name or alias, the rest of the quote its body", () => {
    expect(parseBlocks("> [!WARNING] Data loss\n> The migration drops `users.legacy_id`.\n>\n> - back up first")).toMatchObject([
      { t: "callout", kind: "warning", title: "Data loss", closed: false, blocks: [{ t: "p" }, { t: "list" }] },
    ]);
    expect(parseBlocks(">[!tip]\n> body")).toMatchObject([{ t: "callout", kind: "tip", title: "", blocks: [{ t: "p", text: "body" }] }]);
    expect(parseBlocks("> [!danger] Stop")).toMatchObject([{ t: "callout", kind: "caution", title: "Stop", blocks: [] }]);
    for (const kind of ["DETAILS", "TODO", "tabs"]) expect(parseBlocks(`> [!${kind}] x`).map((b) => b.t)).toEqual(["quote"]);
    // An alert's quote ends at a blank line; an alert in a quote in a quote.
    expect(outline(parseBlocks("> [!NOTE]\n> a\n\n> b"))).toBe("note(p),quote(p)");
    expect(outline(parseBlocks("> > [!NOTE] nested\n> > x"))).toBe("quote(note(p))");
    expect(outline(parseBlocks("> text\n> [!NOTE] not first"))).toBe("quote(p)");
  });

  test("`<details>`: its summary on the opener's line or the next, nested folds, fences inside, unclosed while streaming", () => {
    expect(parseBlocks("<details><summary>Full <code>npm test</code> log</summary>\n\n```\n</details> in a fence\n```\n\n</details>\nafter")).toMatchObject([
      { t: "fold", title: "Full `npm test` log", closed: true, expanded: false, blocks: [{ t: "code", code: "</details> in a fence" }] },
      { t: "p", text: "after" },
    ]);
    expect(parseBlocks("<details>\n<summary>On the next line</summary>\nbody\n</details>")).toMatchObject([{ t: "fold", title: "On the next line", blocks: [{ t: "p", text: "body" }] }]);
    expect(parseBlocks("<details>\n<details><summary>Inner</summary>\nx\n</details>\nouter text\n</details>")).toMatchObject([
      { t: "fold", title: "", closed: true, blocks: [{ t: "fold", title: "Inner", blocks: [{ t: "p", text: "x" }] }, { t: "p", text: "outer text" }] },
    ]);
    expect(parseBlocks("<details open><summary>Shown</summary>\nx\n</details>")).toMatchObject([{ t: "fold", expanded: true }]);
    expect(parseBlocks("<details><summary>One line</summary>body</details>")).toMatchObject([{ t: "fold", title: "One line", closed: true, blocks: [{ t: "p", text: "body" }] }]);
    expect(parseBlocks("<details><summary>Log</summary>\nline 1\nline 2")).toMatchObject([{ t: "fold", closed: false, blocks: [{ t: "p", text: "line 1\nline 2" }] }]);
    expect(outline(parseBlocks("Text\n<details>\nx\n</details>"))).toBe("p,fold(p)");
    expect(outline(parseBlocks("<detailsx>\nx"))).toBe("p");
  });

  test("`<details>` pairs its own tags only: those in its summary don't count for it, those in a nested fold's summary do", () => {
    expect(parseBlocks("<details>\n<details><summary>a <details> b</summary>\nx\n</details>\n</details>\nafter")).toMatchObject([
      { t: "fold", closed: false, blocks: [{ t: "fold", closed: true, blocks: [{ t: "p", text: "x" }] }, { t: "p", text: "</details>\nafter" }] },
    ]);
    // A fence left open in a list item ends with the item: the `<details>` after it is a fold.
    expect(parseBlocks("- item\n  ```\n<details>\nx\n</details>\nafter")).toMatchObject([{ t: "list" }, { t: "fold", closed: true, blocks: [{ t: "p", text: "x" }] }, { t: "p", text: "after" }]);
  });
});

describe("`[INFERENCE]`, omp's inline tag", () => {
  const tag = (raw: string): Inline => ({ t: "tag", name: "inference", raw });

  test("is a tag in any case, but not as a link's text, escaped, in code or as another word", () => {
    expect(parseInline("the cache is stale [INFERENCE] because")).toEqual([t("the cache is stale "), tag("[INFERENCE]"), t(" because")]);
    expect(parseInline("[Inference]")).toEqual([tag("[Inference]")]);
    expect(parseInline("[INFERENCE](https://x.dev) and [INFERENCE] [a](b)")).toEqual([link("https://x.dev", t("INFERENCE")), t(" and "), tag("[INFERENCE]"), t(" "), link("b", t("a"))]);
    expect(parseInline("[INFERENCE][ref], \\[INFERENCE], `[INFERENCE]`, [INFERENCES], [NOTE]")).toEqual([t("[INFERENCE][ref], [INFERENCE], "), code("[INFERENCE]"), t(", [INFERENCES], [NOTE]")]);
    expect(parseInline("**sure [INFERENCE]**")).toEqual([strong(t("sure "), tag("[INFERENCE]"))]);
  });

  test("a link reference definition of its name makes it a reference (`definedTags`)", () => {
    expect(definedTags("It is [INFERENCE].\n\n[inference]: https://example.com/why")).toBe("inference");
    expect(definedTags("> [INFERENCE]: quoted")).toBe("inference");
    expect(definedTags("[INFERENCE] is not a definition, nor is x [inference]: y")).toBe("");
  });
});

/** What `Markdown` reads from a text: its blocks, then the inline text of every paragraph, heading, table cell and rich block in them. */
function parseAll(text: string): number {
  let nodes = 0;
  const inline = (s: string) => {
    nodes += parseInline(s).length;
  };
  const tree = (list: TreeNode[]) => {
    for (const n of list) {
      inline(n.label);
      walk(n.blocks);
      tree(n.children);
    }
  };
  const walk = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.t === "p" || b.t === "h") inline(b.text);
      else if (b.t === "table") for (const cell of [...b.head, ...b.rows.flat()]) inline(cell);
      else if (b.t === "quote") walk(b.blocks);
      else if (b.t === "list") for (const item of b.items) walk(item.blocks);
      else if (b.t === "callout" || b.t === "fold" || b.t === "div") {
        inline(b.title);
        walk(b.blocks);
      } else if (b.t === "group") {
        inline(b.title);
        for (const p of b.panels) {
          inline(p.title);
          walk(p.blocks);
        }
      } else if (b.t === "steps") for (const s of b.items) walk(s.blocks);
      else if (b.t === "stats") for (const s of b.tiles) for (const part of [s.before ?? "", s.value, s.label]) inline(part);
      else if (b.t === "tree") tree(b.nodes);
    }
  };
  walk(parseBlocks(text));
  return nodes;
}

describe("whatever an agent wrote, parsing takes linear time", () => {
  /*
   * Each case parses 400 KB of a shape once, and 50 KB of it eight times: the same work if parsing is linear
   * (up to 1.4× for 400 KB, whose tree stays alive for the collector to trace), eight times as much for 400 KB
   * if it is quadratic, as the scans this guards against were. 400 KB must take under GROWTH× the time of the
   * eight, which counts as at least FLOOR_MS (the timer's and the collector's noise): what grows faster than
   * that is caught, even where the quadratic part is a small share at 50 KB. Runs of the same length are slowed
   * alike by load on the machine, where a short one often runs through a time slice that a long one does not
   * (with more busy threads than cores, the linear shapes still stayed under 2.4×); and the fastest of three
   * rounds counts, more while the times say otherwise (up to ROUNDS: a quadratic parse is slow in every one).
   * CEILING_MS catches what is slow at any size: a linear parse reads 400 KB in 10 to 70 ms, the quadratic
   * ones took seconds to minutes.
   */
  const GROWTH = 2.5;
  const FLOOR_MS = 3;
  const ROUNDS = 9;
  const CEILING_MS = 1500;
  const rep = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length));

  function expectLinear(make: (n: number) => string, parse: (src: string) => unknown): void {
    const small = make(50_000);
    const large = make(400_000);
    let eightSmall = Number.POSITIVE_INFINITY;
    let once = Number.POSITIVE_INFINITY;
    for (let round = 0; round < ROUNDS; round++) {
      let start = performance.now();
      for (let k = 0; k < 8; k++) parse(small);
      eightSmall = Math.min(eightSmall, performance.now() - start);
      start = performance.now();
      parse(large);
      once = Math.min(once, performance.now() - start);
      if (round >= 2 && (once < GROWTH * Math.max(eightSmall, FLOOR_MS) || once >= CEILING_MS)) break;
    }
    expect(once).toBeLessThan(GROWTH * Math.max(eightSmall, FLOOR_MS));
    expect(once).toBeLessThan(CEILING_MS);
  }

  // `plain`: no markup is there to read, so the whole text comes out as it went in
  const inlineCases: Record<string, { make: (n: number) => string; plain?: boolean }> = {
    "[": { make: rep("["), plain: true },
    "![": { make: rep("!["), plain: true },
    "[a](": { make: rep("[a]("), plain: true },
    "[a](b ": { make: rep("[a](b "), plain: true },
    '[a](b "': { make: rep('[a](b "'), plain: true },
    "[a]( … then one quote": { make: (n) => `${rep("[a](")(n)} "${"x".repeat(n)}`, plain: true },
    "<http://": { make: rep("<http://"), plain: true },
    "*": { make: rep("*"), plain: true },
    "*a ": { make: rep("*a "), plain: true },
    "_a ": { make: rep("_a "), plain: true },
    "~": { make: rep("~"), plain: true },
    "$": { make: rep("$"), plain: true },
    "$a ": { make: rep("$a "), plain: true },
    "$$": { make: rep("$$"), plain: true },
    "`": { make: rep("`") },
    "`a": { make: rep("`a") },
    "``a`": { make: rep("``a`") },
    "\\(": { make: rep("\\(") },
    "\\*": { make: rep("\\*") },
    "**a ": { make: rep("**a ") },
    "$a…a$": { make: (n) => `$${"a".repeat(n)}$` },
    "spaces before a hard break": { make: (n) => `a${" ".repeat(n)}b  \nc` },
    "one line per word": { make: rep("some words on a line\n") },
    "[*`$_~<!\\ a": { make: rep("[*`$_~<!\\ a") },
    "![a]($\\(`*_<http://": { make: rep("![a]($\\(`*_<http://") },
    "unclosed emphasis chained to its closers": { make: (n) => `${"_a ".repeat(n / 6)}${"_".repeat(n / 2)}` },
    "[INFERENCE": { make: rep("[INFERENCE"), plain: true },
    "[INFERENCE] ": { make: rep("[INFERENCE] ") },
    "[![": { make: rep("[!["), plain: true },
    "[![a](b)](": { make: rep("[![a](b)](") },
    "[![a](b)] ": { make: rep("[![a](b)] ") },
    "<img ": { make: rep("<img "), plain: true },
    '<img a="': { make: rep('<img a="'), plain: true },
    "<img a … then one >": { make: (n) => `${rep('<img a="b" c=')(n)}>`, plain: true },
    "an <img> of many attributes": { make: (n) => `<img ${"a ".repeat(n / 2)}` , plain: true },
    "an <img> of many blanks": { make: (n) => `<img a${" ".repeat(n)}`, plain: true },
    "![a](b){width=": { make: rep("![a](b){width=") },
  };
  for (const [name, { make, plain }] of Object.entries(inlineCases)) {
    test(`inline: ${name}`, () => {
      expectLinear(make, parseInline);
      if (plain) {
        const src = make(400_000);
        expect(parseInline(src)).toEqual([t(src)]);
      }
    });
  }

  test("inline: a long run of letters between dollars is one formula", () => {
    expect(parseInline(`$${"a".repeat(400_000)}$`)).toEqual([{ t: "math", tex: "a".repeat(400_000), display: false }]);
  });

  test("inline: blanks before a hard break and one line per word keep their text", () => {
    expect(parseInline(`a${" ".repeat(1000)}b  \nc`)).toEqual([t(`a${" ".repeat(1000)}b`), br, t("c")]);
    expect(parseInline("some words\non a line\n")).toEqual([t("some words on a line ")]);
  });

  const blockCases: Record<string, (n: number) => string> = {
    "a heading with a long run of blanks": (n) => `# a${" ".repeat(n)}b`,
    "a heading closed by many hashes": (n) => `# a ${"#".repeat(n)} b`,
    "a table row, then blanks": (n) => `a|b\n${" ".repeat(n)}x`,
    "a table with a wide separator": (n) => `a|b\n${"|-".repeat(n / 2)}x`,
    "a fence whose line holds U+2028": (n) => `\`\`\`${"a".repeat(n)}\u2028`,
    "a list item whose line holds U+2028": (n) => `-${" ".repeat(n)}a\u2028`,
    "bare \\[ lines, then a blank line": (n) => `${"\\[\n".repeat(n / 3)}\n`,
    "$$ openers between headings, no blank line": (n) => "$$ a\n# h\n".repeat(n / 9),
    "markers nested: > ": (n) => `${"> ".repeat(n / 2)}x`,
    "markers nested: - ": (n) => `${"- ".repeat(n / 2)}x`,
    "markers nested: 1. ": (n) => `${"1. ".repeat(n / 3)}x`,
    "markers nested: -  -  -": (n) => `-${" -".repeat(n / 2)}x`,
    "one paragraph of many lines": rep("a line of text that is not special\n"),
    "many list items": rep("- item one\n"),
    "many quote lines": rep("> quoted line\n"),
    "many short paragraphs": rep("para text\n\n"),
    "many headings": rep("# Head *x*\n"),
    "directive openers never closed": rep(":::note\n"),
    "directive openers with text never closed": rep(":::note Title\ntext\n"),
    "closers only": rep(":::\n"),
    "openers and closers of mixed colon counts": rep("::::note\n:::tip\n:::::\n::::::aside\n:::\n"),
    "openers of ever more colons, then one closer": (n) => `${Array.from({ length: Math.ceil(Math.sqrt(n)) }, (_, i) => `${":".repeat(3 + i)}note`).join("\n")}\n:::`,
    "tabs in a row": rep(":::tab A\nx\n:::\n"),
    "unclosed tabs, one in the next": rep(":::tab A\n"),
    "steps, stats and trees": rep(":::steps\n- ✓ a\n:::\n:::stats\n- 1 → 2 · a\n:::\n:::tree\n- a/\n  - b\n:::\n"),
    "a stat of many arrows": (n) => `:::stats\n- ${"1 → ".repeat(n / 4)}\n:::`,
    "a fence never closed inside a directive": (n) => `:::note\n\`\`\`\n${":::\n".repeat(n / 4)}`,
    "details never closed": rep("<details>\n"),
    "details tags on one line": (n) => "<details>".repeat(n / 9),
    "details tags without their >": (n) => `<details>\n${"<details x ".repeat(n / 11)}`,
    "a summary of unclosed tags": (n) => `<details><summary>${"<a".repeat(n / 2)}</summary>\nx`,
    "alert lines": rep("> [!NOTE] x\n"),
    "quote markers, then an alert's head being written": (n) => `${"> ".repeat(n / 2)}[!NO`,
    "quote markers before a tag's link definition": (n) => `${"> ".repeat(n / 2)}[inference]: x`,
    "a paragraph of colon lines": rep(":a\n"),
  };
  for (const [name, make] of Object.entries(blockCases)) {
    // What `Markdown` reads of a message while it streams and once it is whole.
    test(`blocks: ${name}`, () =>
      expectLinear(make, (src) => {
        const shown = streamingShown(src);
        parseAll(shown);
        if (shown !== src) parseAll(src);
        definedTags(src);
      }));
  }
});
