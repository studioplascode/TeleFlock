import { describe, expect, test } from "bun:test";
import type { RadarIndex, RadarInfo, RadarWorktree } from "@/core/gen";
import { hostsToRead, ignoredIn, pairId, type RadarHost, radarByAgent } from "./match";

const info = (over: Partial<RadarInfo> = {}): RadarInfo => ({ rev: 1, pairs: [], upstream: [], remotes: [], ignore: [], ignoreDefault: true, ignored: [], ...over });

const tree = (path: string, agents: string[], remote: string, files: RadarWorktree["files"], base = "b1"): RadarWorktree => ({ path, agents, remote, base, files, more: 0, at: 0 });

function host(hostId: string, hostname: string, worktrees: RadarWorktree[], over: Partial<RadarHost> = {}): RadarHost {
  const index: RadarIndex = { rev: 1, worktrees };
  return { hostId, hostname, session: "default", online: true, radar: info({ remotes: worktrees.flatMap((w) => w.remote ?? []) }), index, ...over };
}

describe("pairs across hosts, matched by remote", () => {
  const auth = (path: string, agent: string, remote: string, lines: [number, number]) => tree(path, [agent], remote, [{ path: "src/auth.ts", hunks: [lines] }]);

  test("one repository on two hosts, its remote spelled two ways: both agents get the pair, each seeing the other", () => {
    const a = host("bitron", "bitron", [auth("/w/fix-auth", "t1", "git@github.com:Aron/app.git", [40, 58])]);
    const b = host("nocto", "noctunator", [auth("/home/a/app-login", "t9", "https://github.com/aron/app", [50, 51])]);
    const r = radarByAgent([a, b]);
    const mine = r["bitron::t1"]?.collisions[0];
    expect(mine?.kind).toBe("lines");
    expect(mine?.crossHost).toBe(true);
    expect(mine?.other).toEqual({ hostId: "nocto", path: "/home/a/app-login", agents: ["nocto::t9"] });
    expect(mine?.refs).toEqual([
      { host: "bitron", path: "/w/fix-auth" },
      { host: "noctunator", path: "/home/a/app-login" },
    ]);
    expect(r["nocto::t9"]?.collisions[0]?.other.agents).toEqual(["bitron::t1"]);
  });

  test("other repositories, files apart from each other, an offline host: no pair", () => {
    const a = host("bitron", "bitron", [auth("/w/a", "t1", "git@github.com:o/app.git", [40, 58])]);
    expect(radarByAgent([a, host("nocto", "noctunator", [auth("/w/b", "t9", "git@github.com:o/other.git", [40, 58])])])).toEqual({});
    const elsewhere = host("nocto", "noctunator", [tree("/w/b", ["t9"], "git@github.com:o/app.git", [{ path: "src/other.ts", hunks: [[1, 2]] }])]);
    expect(radarByAgent([a, elsewhere])).toEqual({});
    expect(radarByAgent([a, host("nocto", "noctunator", [auth("/w/b", "t9", "git@github.com:o/app.git", [40, 41])], { online: false })])).toEqual({});
  });

  test("one host added twice (same machine and herdr session) is never paired with itself", () => {
    const w = [auth("/w/a", "t1", "git@github.com:o/app.git", [40, 58])];
    expect(radarByAgent([host("h1", "aron-dev", w), host("h2", "aron-dev", w)])).toEqual({});
    expect(hostsToRead([host("h1", "aron-dev", w), host("h2", "aron-dev", w)])).toEqual([]);
  });

  test("an ignore on either host hides the pair until it gets stronger", () => {
    const a = host("bitron", "bitron", [auth("/w/a", "t1", "git@github.com:o/app.git", [40, 58])]);
    const same = host("nocto", "noctunator", [tree("/w/b", ["t9"], "git@github.com:o/app.git", [{ path: "src/auth.ts", hunks: [[100, 101]] }])]);
    const ignore = (kind: "files" | "lines") => info({ remotes: ["git@github.com:o/app.git"], ignored: [{ a: { host: "noctunator", path: "/w/b" }, b: { host: "bitron", path: "/w/a" }, kind, at: 1 }] });
    expect(radarByAgent([a, { ...same, radar: ignore("files") }])).toEqual({});
    const meeting = host("nocto", "noctunator", [auth("/w/b", "t9", "git@github.com:o/app.git", [50, 51])], { radar: ignore("files") });
    expect(radarByAgent([a, meeting])["bitron::t1"]?.collisions[0]?.kind).toBe("lines");
    expect(radarByAgent([{ ...a, radar: ignore("lines") }, meeting])).toEqual({});
  });
});

describe("the hosts' own pairs and main moving", () => {
  test("a host's pair reaches every agent of both worktrees; main moved reaches its worktree's agents", () => {
    const radar = info({
      pairs: [{ a: { path: "/w/a", agents: ["t1", "t2"] }, b: { path: "/w/b", agents: ["t3"] }, kind: "files", files: [{ path: "x.rs", lines: false }], more: 0 }],
      upstream: [{ path: "/w/b", agents: ["t3"], base: "origin/main", commits: 4, files: ["x.rs"], more: 0 }],
    });
    const r = radarByAgent([{ hostId: "h", hostname: "aron-dev", session: "default", online: true, radar }]);
    expect(Object.keys(r).sort()).toEqual(["h::t1", "h::t2", "h::t3"]);
    expect(r["h::t2"]?.collisions[0]?.other.agents).toEqual(["h::t3"]);
    expect(r["h::t3"]?.collisions[0]?.other.agents).toEqual(["h::t1", "h::t2"]);
    expect(r["h::t3"]?.upstream?.commits).toBe(4);
    expect(r["h::t1"]?.upstream).toBeUndefined();
  });

  test("an agent's pairs: meeting lines first, then its own host's", () => {
    const radar = info({
      pairs: [
        { a: { path: "/w/a", agents: ["t1"] }, b: { path: "/w/b", agents: ["t2"] }, kind: "files", files: [{ path: "x.rs", lines: false }], more: 0 },
        { a: { path: "/w/a", agents: ["t1"] }, b: { path: "/w/c", agents: ["t3"] }, kind: "lines", files: [{ path: "y.rs", lines: true }], more: 0 },
      ],
    });
    const r = radarByAgent([{ hostId: "h", hostname: "aron-dev", session: "default", online: true, radar }]);
    expect(r["h::t1"]?.collisions.map((c) => c.other.path)).toEqual(["/w/c", "/w/b"]);
  });
});

describe("which hosts' indexes the app reads", () => {
  test("only online radar hosts that share a repository with another one", () => {
    const app = (path: string) => tree(path, ["t"], "git@github.com:o/app.git", []);
    const other = tree("/w/z", ["t"], "git@github.com:o/zzz.git", []);
    const hosts = [host("a", "a", [app("/w/1")]), host("b", "b", [app("/w/2"), other]), host("c", "c", [other]), host("d", "d", [app("/w/3")], { online: false }), { ...host("e", "e", [app("/w/4")]), radar: undefined }];
    expect(hostsToRead(hosts).sort()).toEqual(["a", "b", "c"]);
  });

  test("a pair is one id in either order, and an ignore of a weaker overlap no longer holds", () => {
    const a = { host: "h1", path: "/w/a" };
    const b = { host: "h2", path: "/w/b" };
    expect(pairId(a, b)).toBe(pairId(b, a));
    const list = [{ a, b, kind: "files" as const, at: 1 }];
    expect(ignoredIn(list, pairId(b, a), "files")).toBe(true);
    expect(ignoredIn(list, pairId(b, a), "lines")).toBe(false);
  });
});
