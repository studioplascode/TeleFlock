import { describe, expect, test } from "bun:test";
import type { McpCatalog } from "../gen";
import { ManualClock } from "./clock";
import { type CatalogKnob, DemoCatalog } from "./mcpCatalog";
import { DEMO_CATALOG } from "./mcpCatalogFixture";

function demo(knob: CatalogKnob = null, runtimes = ["npx", "uvx", "docker"]) {
  const clock = new ManualClock();
  const catalog = new DemoCatalog({ clock, runtimes, knob });
  const ask = (p: Record<string, unknown> = {}) => catalog.call(p) as McpCatalog;
  return { clock, catalog, ask };
}

const names = (a: McpCatalog) => a.items.map((e) => e.server.name);

describe("demo mcp.catalog", () => {
  test("search: the publisher's own server first; omp's own tools left out and counted", () => {
    const { ask } = demo();
    expect(names(ask({ query: "notion" }))[0]).toBe("com.notion/mcp");
    expect(names(ask({ query: "linear" }))[0]).toBe("app.linear/linear");
    expect(names(ask({ query: "sentry" }))[0]).toBe("io.github.getsentry/sentry-mcp");
    expect(names(ask({ query: "postgr" }))).toContain("io.github.pgEdge/postgres-mcp");
    const exa = ask({ query: "exa" });
    expect(names(exa)).not.toContain("ai.exa/exa");
    expect(exa.leftOut).toBe(1);
    expect(ask({ query: "nothing like this" }).total).toBe(0);
  });

  test("filters keep what they say, counts match, pages don't repeat", () => {
    const { ask } = demo();
    const all = ask({ limit: 100 });
    expect(all.total).toBe(DEMO_CATALOG.length - 2);
    expect(all.leftOut).toBe(2);
    const remote = ask({ kind: "remote", limit: 100 });
    expect(remote.total).toBe(all.counts.remote);
    expect(remote.items.every((e) => e.server.remotes.length > 0)).toBe(true);
    const keyless = ask({ noKey: true, limit: 100 });
    expect(keyless.total).toBe(all.counts.noKey);
    expect(keyless.items.some((e) => e.needsKey)).toBe(false);
    const domains = ask({ verifiedDomain: true, limit: 100 });
    expect(domains.items.every((e) => e.publisher.kind === "domain")).toBe(true);
    // No dnx on the demo host: the NuGet-only server doesn't run there.
    const here = ask({ runnable: true, limit: 100 });
    expect(here.total).toBe(all.counts.runnable);
    expect(names(here)).not.toContain("com.microsoft/nuget");
    expect(names(all)).toContain("com.microsoft/nuget");
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = ask({ limit: 7, ...(cursor ? { cursor } : {}) });
      seen.push(...names(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(all.total);
    expect(seen.length).toBe(all.total);
  });

  test("Update now runs for a moment; waitMs waits for it on the demo clock", async () => {
    const { clock, catalog, ask } = demo();
    const before = ask().sync;
    expect(before.complete && !before.running).toBe(true);
    expect(ask({ refresh: true }).sync.running).toBe(true);
    const waited = catalog.call({ waitMs: 10_000 }) as Promise<McpCatalog>;
    clock.advance(1600);
    const after = await waited;
    expect(after.sync.running).toBe(false);
    expect(after.sync.syncedAt).toBe(clock.now() - 100);
  });

  test("while the first copy is made: it grows A–Z, and the registry's name search answers too", () => {
    const { clock, ask } = demo("copying");
    const early = ask({ query: "memory" });
    expect(early.sync.complete).toBe(false);
    expect(early.sync.running).toBe(true);
    expect(early.live).toBe(true);
    expect(names(early)).toContain("io.github.modelcontextprotocol/server-memory");
    const first = ask().sync.servers;
    clock.advance(5000);
    expect(ask().sync.servers).toBeGreaterThan(first);
    clock.advance(60_000);
    const done = ask({ query: "memory" });
    expect(done.sync.complete && !done.live).toBe(true);
    expect(done.sync.servers).toBe(DEMO_CATALOG.length);
  });

  test("offline: the copy stays, the answer says why it is old; an old host has no catalog", () => {
    const { clock, ask } = demo("offline");
    const a = ask({ refresh: true });
    expect(a.sync.error).toContain("resolve host");
    expect(a.total).toBeGreaterThan(0);
    clock.advance(2000);
    expect(ask().sync.syncedAt).toBe(clock.now() - 2000 - 3 * 24 * 3_600_000);
    expect(() => demo("old").ask()).toThrow(/Unknown method/);
  });
});
