import { describe, expect, test } from "bun:test";
import type { Service, ServiceList } from "../gen";
import { DemoServices } from "./services";

describe("demo services (omp ≥ 19)", () => {
  test("a stop naming a generation a restart replaced is refused; the listed one stops", () => {
    let now = 1_000_000;
    const demo = new DemoServices({ now: () => now, owner: () => "a1" });
    const list = () => demo.call("services.list", {}) as ServiceList;
    const web = () => list().scopes[0]!.services.find((s) => s.name === "web")!;
    const listed: Service = web();
    expect(listed).toMatchObject({ kind: "proc", state: "ready", ports: [5173], agentId: "a1" });
    demo.call("services.restart", { id: listed.id, name: "web" });
    expect(web().generation).not.toBe(listed.generation);
    expect(() => demo.call("services.stop", { id: listed.id, name: "web", generation: listed.generation })).toThrow(expect.objectContaining({ code: "service_changed" }));
    now += 1_000;
    expect(demo.call("services.stop", { id: listed.id, name: "web", generation: web().generation })).toMatchObject({ state: "exited", exitReason: "stopped" });
    expect(demo.call("services.logs", { id: listed.id, name: "web" })).toMatchObject({ state: "exited" });
    // omp's own units and the session's kernels come with the agent's session.
    expect(list().scopes.map((s) => [s.kind, s.services.length, s.ompUnits?.length ?? 0])).toEqual([
      ["project", 2, 1],
      ["global", 0, 6],
      ["session", 0, 2],
    ]);
  });
});
