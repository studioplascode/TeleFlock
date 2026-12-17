import { describe, expect, test } from "bun:test";
import type { Service, ServiceList, ServiceScope } from "@/core/gen";
import { actionsOf, commandCounts, groupsSummary, ompServices, scopeTitle, serviceRef, sessionProcesses, shownCommands, waitingFor } from "./servicesModel";

const unit = (name: string, extra: Partial<Service> = {}): Service => ({
  name,
  id: `id-${name}`,
  state: "ready",
  createdAt: 1,
  startedAt: 1,
  restartCount: 0,
  outputBytes: 0,
  persist: false,
  detached: false,
  supervised: true,
  ports: [],
  ...extra,
});
const proc = (name: string, extra: Partial<Service> = {}) => unit(name, { kind: "proc", generation: `gen-${name}`, ...extra });

/** What hostd answers on an omp ≥ 19 host: a project, the machine, a session. */
const shop: ServiceScope = {
  kind: "project",
  runtimeDir: "project:/home/lab/src/shop/.wt/fix-cart",
  projectDir: "/home/lab/src/shop/.wt/fix-cart",
  repo: "shop",
  worktree: "fix-cart",
  services: [proc("web", { ports: [5173] }), proc("tunnel", { adopted: true, supervised: false }), proc("old", { state: "exited", exitedAt: 5 })],
  ompUnits: [unit("rust-analyzer", { kind: "lsp", label: "lsp rust-analyzer" })],
};
const machine: ServiceScope = {
  kind: "global",
  runtimeDir: "global",
  services: [],
  ompUnits: [
    unit("sha256:a", { kind: "mcp", label: "mcp github", leases: 1 }),
    unit("sha256:b", { kind: "mcp", label: "mcp github", leases: 1 }),
    unit("room", { kind: "agents", label: "agent mesh" }),
    unit("gone", { kind: "predict", label: "text prediction", state: "exited" }),
  ],
};
const session: ServiceScope = {
  kind: "session",
  runtimeDir: "session:0198a1b2-0000-7000-8000-00000000000a",
  session: "0198a1b2-0000-7000-8000-00000000000a",
  agentId: "a1",
  services: [],
  ompUnits: [unit("js-eval:7001", { kind: "external", label: "js eval", pid: 7001 }), unit("pty:7100", { kind: "external", label: "pty: npm test", state: "exited" })],
};
const list: ServiceList = { scopes: [shop, machine, session], at: 0 };

describe("services model", () => {
  test("only commands get actions: omp's own services and a session's processes are looked at", () => {
    expect(actionsOf(shop.services[0]!)).toEqual({ logs: true, restart: true, stop: true });
    // An adopted process has no command to restart; an ended one nothing to stop.
    expect(actionsOf(shop.services[1]!)).toEqual({ logs: true, restart: false, stop: true });
    expect(actionsOf(shop.services[2]!)).toEqual({ logs: true, restart: true, stop: false });
    expect(actionsOf(machine.ompUnits![0]!)).toEqual({ logs: false, restart: false, stop: false });
    expect(actionsOf(session.ompUnits![0]!)).toEqual({ logs: false, restart: false, stop: false });
    // An older omp's broker processes are all commands.
    expect(actionsOf(unit("web"))).toEqual({ logs: true, restart: true, stop: true });
  });

  test("a command is named by id and the generation listed on omp ≥ 19, by scope and name on older omp", () => {
    expect(serviceRef(shop, shop.services[0]!)).toEqual({ name: "web", id: "id-web", generation: "gen-web", dir: "/home/lab/src/shop/.wt/fix-cart" });
    expect(serviceRef(session, proc("api"))).toEqual({ name: "api", id: "id-api", generation: "gen-api" });
    const older: ServiceScope = { kind: "global", runtimeDir: "/r/g", service: "browser-relay", services: [unit("omp.browser.relay")] };
    expect(serviceRef(older, older.services[0]!)).toEqual({ name: "omp.browser.relay", global: "browser-relay" });
    expect(serviceRef({ ...shop, repo: undefined }, unit("web"))).toEqual({ name: "web", dir: "/home/lab/src/shop/.wt/fix-cart" });
  });

  test("scopes are titled by repository and worktree, session agent, or the machine", () => {
    expect(scopeTitle(shop)).toEqual({ title: "shop › fix-cart", detail: "/home/lab/src/shop/.wt/fix-cart" });
    expect(scopeTitle({ ...shop, projectDir: "/home/lab/src/shop", worktree: undefined }).title).toBe("shop");
    expect(scopeTitle({ ...shop, projectDir: "/home/lab/src/shop/web", worktree: undefined }).title).toBe("shop › web");
    expect(scopeTitle({ ...shop, repo: undefined, worktree: undefined }).title).toBe("fix-cart");
    expect(scopeTitle(session, "Billing fix").title).toBe("Billing fix");
    expect(scopeTitle(session).title).toBe("Session …0000000a");
    expect(scopeTitle(machine).title).toBe("Global");
    expect(scopeTitle({ kind: "global", runtimeDir: "/r", service: "browser-relay", services: [] }).title).toBe("Global · browser-relay");
  });

  test("omp's machine services collapse by label, running ones first; ended ones only when shown", () => {
    const groups = ompServices(list, false);
    expect(groups.map((g) => [g.label, g.units.length, g.live])).toEqual([
      ["agent mesh", 1, 1],
      ["lsp rust-analyzer", 1, 1],
      ["mcp github", 2, 2],
    ]);
    expect(groupsSummary(groups)).toBe("agent mesh · lsp rust-analyzer · mcp github ×2");
    expect(ompServices(list, true).at(-1)?.label).toBe("text prediction");
    // An older omp's list has no units of omp's own.
    expect(ompServices({ scopes: [{ ...shop, ompUnits: undefined }], at: 0 }, true)).toEqual([]);
  });

  test("a session's processes stay with their session, never among the commands", () => {
    expect(sessionProcesses(list, false).map((g) => [g.scope.agentId, g.units.map((u) => u.label)])).toEqual([["a1", ["js eval"]]]);
    expect(sessionProcesses(list, true)[0]!.units).toHaveLength(2);
    expect(commandCounts(list)).toEqual({ running: 2, ended: 1 });
    expect(shownCommands(shop, false).map((s) => s.name)).toEqual(["web", "tunnel"]);
    expect(shownCommands(session, true)).toEqual([]);
  });

  test("a starting command says what it waits for", () => {
    expect(waitingFor({ state: "starting", readyPending: ["port"] })).toBe("waiting for its port");
    expect(waitingFor({ state: "starting", readyPending: ["log", "port"] })).toBe("waiting for its ready line and its port");
    expect(waitingFor({ state: "ready", readyPending: ["port"] })).toBeUndefined();
  });
});
