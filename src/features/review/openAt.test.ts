import { describe, expect, test } from "bun:test";
import { changedFileOnHost } from "@/features/session/inspector/changedFiles";
import { diffPathOf } from "./openAt";

const paths = ["Cargo.lock", "a.ts", "crates/x/src/a.ts", "src/a.ts", "src/b.ts"];

describe("opening Review at a file the session listed", () => {
  test("a file under the repository is the diff's file at its path there", () => {
    expect(diffPathOf("/w/repo/src/b.ts", paths, "/w/repo")).toBe("src/b.ts");
    expect(diffPathOf("/w/repo/a.ts", paths, "/w/repo/")).toBe("a.ts");
    // A session in a folder of the repository lists its files from there.
    expect(diffPathOf("/w/repo/crates/x/src/a.ts", paths, "/w/repo")).toBe("crates/x/src/a.ts");
    expect(diffPathOf("c:\\W\\Repo\\src\\a.ts", paths, "C:/w/repo")).toBe("src/a.ts");
  });

  test("a file the diff does not hold is none of its files, though one ends the same", () => {
    expect(diffPathOf("/w/repo/lib/a.ts", paths, "/w/repo")).toBeUndefined();
    expect(diffPathOf("/w/other-worktree/src/a.ts", paths, "/w/repo")).toBeUndefined();
    expect(diffPathOf("/w/repo-old/src/a.ts", paths, "/w/repo")).toBeUndefined();
    expect(diffPathOf("/w/repo/src/a.ts", paths, undefined)).toBeUndefined();
  });

  test("a path in the repository is matched as it is", () => {
    expect(diffPathOf("src/a.ts", paths, "/w/repo")).toBe("src/a.ts");
    expect(diffPathOf("docs/a.ts", paths, "/w/repo")).toBeUndefined();
  });

  test("a file the agent named with `.` or `..` in its path is still the diff's file", () => {
    expect(diffPathOf(changedFileOnHost("./src/a.ts", "/w/repo"), paths, "/w/repo")).toBe("src/a.ts");
    expect(diffPathOf(changedFileOnHost("lib/../src/b.ts", "/w/repo/"), paths, "/w/repo")).toBe("src/b.ts");
    expect(diffPathOf("/w/repo/crates/x/./src/../src/a.ts", paths, "/w/repo/.")).toBe("crates/x/src/a.ts");
    expect(diffPathOf("./src/a.ts", paths, "/w/repo")).toBe("src/a.ts");
    expect(diffPathOf(changedFileOnHost("../repo-old/src/a.ts", "/w/repo"), paths, "/w/repo")).toBeUndefined();
  });
});
