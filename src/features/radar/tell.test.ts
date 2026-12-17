import { describe, expect, test } from "bun:test";
import { tellText } from "./tell";

describe("Tell both: what each agent is told about the other's change", () => {
  test("the same lines: who, where, the file, its lines there and the function around them, the other files", () => {
    const text = tellText({
      about: { name: "fix-auth", branch: "fix-auth", host: "noctunator" },
      kind: "lines",
      file: "src/auth/session.ts",
      ranges: [
        [40, 59],
        [70, 70],
      ],
      section: "export function validateToken(token: string): boolean {",
      others: ["src/auth/token.ts"],
      more: 2,
    });
    expect(text).toBe(
      "Heads-up from TeleFlock's collision radar: fix-auth (branch fix-auth on noctunator) is changing the same lines as you in `src/auth/session.ts` (its changes at lines 40–58, after line 69, in `export function validateToken(token: string): boolean {`). It also changes `src/auth/token.ts` and 2 more files, which you change too. Merging both will conflict there: keep that in mind before you change them further.",
    );
  });

  test("the same file on this host: another worktree, lines apart, a long section cut", () => {
    const text = tellText({ about: { name: "api-fix" }, kind: "files", file: "README.md", ranges: [[3, 4]], section: `fn ${"x".repeat(80)}()`, others: [], more: 0 });
    expect(text.startsWith("Heads-up from TeleFlock's collision radar: api-fix (in another worktree of this repository) is also changing `README.md` (its change at line 3, in `fn xxx")).toBe(true);
    expect(text).toContain("…`), apart from the lines you change. Both changes have to fit together when they merge.");
    expect(text).not.toContain("It also changes");
  });

  test("without its lines (its diff not read yet) the note still names file and agent", () => {
    expect(tellText({ about: { name: "b", branch: "feat/b" }, kind: "lines", file: "a.rs", others: [], more: 0 })).toContain("b (branch feat/b in another worktree of this repository) is changing the same lines as you in `a.rs`. Merging");
  });
});
