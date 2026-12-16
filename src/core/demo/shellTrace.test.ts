import { describe, expect, test } from "bun:test";
import type { BashView, SessionSnapshot, TranscriptItem } from "../gen";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

type Tool = Extract<TranscriptItem, { kind: "tool" }>;

function rig() {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  const open = async () => {
    const p = engine.callHost("forge", "session.open", { agentId: "ci" });
    clock.advance(400);
    return ((await p) as SessionSnapshot).items;
  };
  // forge comes online
  clock.advance(3000);
  return { clock, open };
}

/** ci's bash calls omp's shell engine traced, oldest first. */
const traced = (items: TranscriptItem[]) => items.filter((i): i is Tool => i.kind === "tool" && i.view?.type === "bash" && i.view.script != null);
const view = (t: Tool | undefined) => t?.view as BashView;
const rowWith = (v: BashView, text: string) => v.script?.rows.find((r) => r.segments.map((s) => s.text).join("").startsWith(text));

describe("demo: bash calls with omp's script view", () => {
  test("ci's history: a finished run with the values it read and its timings", async () => {
    const r = rig();
    const [host] = traced(await r.open());
    const v = view(host);
    expect(host?.status).toBe("ok");
    expect(host?.intent).toBe("Measuring host-wide disk writes during a cold run");
    expect(v.timeoutS).toBe(90);
    expect(v.script).toMatchObject({ traced: true });
    expect(v.script?.running).toBeUndefined();
    expect(rowWith(v, "a = ⟨awk")?.annotations).toEqual([{ name: "a", value: "13209833226" }]);
    expect(rowWith(v, "sleep")?.meta).toBe("30.00s");
    expect(rowWith(v, "docker")?.segments.some((s) => s.style === "badge" && s.text.includes("first 8"))).toBe(true);
    expect(v.output).toContain("written in 30 s: 1988 MiB");
  });

  test("ci's history: an ssh call whose script argument shows as omp 19.4's nested script", async () => {
    const r = rig();
    const remote = traced(await r.open()).find((t) => t.intent === "Checking the runner host over ssh");
    const v = view(remote);
    expect(remote?.status).toBe("error");
    expect(v.exitCode).toBe(255);
    const rows = v.script?.rows ?? [];
    const at = rows.findIndex((row) => row.segments[0]?.text === "ssh");
    expect(rows[at]).toMatchObject({ state: "fail", meta: "exit 255 · 31ms", effects: [{ kind: "network", glyph: "⇅" }] });
    expect(rows[at]?.segments.at(-1)).toEqual({ text: "⟦script ↓⟧", style: "chip emb" });
    const body = rows.slice(at + 1, at + 7).map((row) => `${row.depth}:${row.segments.map((s) => s.text).join("")}`);
    expect(body).toEqual(["1:┌ remote/untraced: no per-command remote outcomes", "1:hostname", "1:docker --version", '1:for c in ["ci-1", "ci-2"]:', '2:print("%s\\\\n", f"{c}")', "1:└"]);
    expect(rowWith(v, "w = ⟨mktemp")?.annotations).toEqual([{ name: "w", value: "/dev/shm/x.iMiy" }]);
  });

  test("ci opens mid-run, two statements failed and `sleep 30` executing, and finishes", async () => {
    const r = rig();
    const live = traced(await r.open()).at(-1);
    const v = view(live);
    expect(live?.status).toBe("running");
    expect(live?.intent).toBe("Measuring writes on the VM 102 LV only");
    expect(v.script).toMatchObject({ running: true, executing: true, traced: true });
    expect(rowWith(v, "d = ⟨readlink")).toMatchObject({ state: "fail", meta: "exit 1", annotations: [{ name: "d", value: "" }] });
    expect(rowWith(v, "sleep")).toMatchObject({ state: "running", active: true });
    expect(rowWith(v, "sleep")?.segments.every((s) => s.active)).toBe(true);
    expect(rowWith(v, "sudo")?.state).toBeUndefined();
    expect(rowWith(v, "sudo")?.effects?.[0]).toMatchObject({ kind: "privilege", glyph: "⇪" });
    expect(live?.output).toBe("basename: missing operand\nLV -> \n");
    // the sleep ends 30 s into the run
    r.clock.advance(25_000);
    const done = traced(await r.open()).find((t) => t.id === live?.id);
    const after = view(done);
    expect(done?.status).toBe("ok");
    expect(after.script?.running).toBeUndefined();
    expect(rowWith(after, "sleep")).toMatchObject({ state: "ok", meta: "30.00s" });
    expect(after.output).toContain("pve-vm--112--disk--0");
    expect(done?.durationMs).toBeGreaterThan(30_000);
  });
});
