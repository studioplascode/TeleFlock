import { describe, expect, test } from "bun:test";
import { parseInline } from "@/features/session/markdown/parse";
import type { BashView, SessionSnapshot, TranscriptItem } from "../gen";
import { ManualClock } from "./clock";
import { DemoEngine } from "./engine";

async function flakyItems(): Promise<TranscriptItem[]> {
  const clock = new ManualClock();
  const engine = new DemoEngine({ mode: "backend", clock });
  clock.advance(3000);
  const connect = engine.callHost("forge", "agent.connect", { agentId: "flaky" });
  clock.advance(2000);
  await connect;
  const open = engine.callHost("forge", "session.open", { agentId: "flaky" });
  clock.advance(400);
  return ((await open) as SessionSnapshot).items;
}

describe("demo: omp 19.4's transcript in the flaky agent", () => {
  test("every image the agent references is one the user's messages before it carry", async () => {
    const items = await flakyItems();
    let images = 0;
    let refs = 0;
    for (const it of items) {
      if (it.kind === "user") images += it.images.length;
      if (it.kind !== "assistant") continue;
      for (const n of parseInline(it.text)) {
        if (n.t !== "ref" || n.kind !== "IMG") continue;
        refs++;
        expect(n.n).toBeLessThanOrEqual(images);
      }
    }
    expect(refs).toBeGreaterThan(0);
  });

  test("a bash call that was one MCP command keeps its output for that command's card", async () => {
    const items = await flakyItems();
    const sole = items.find((i) => i.kind === "tool" && i.view?.type === "bash" && i.view.toolCommands?.some((c) => c.sole));
    const v = (sole?.kind === "tool" ? sole.view : undefined) as BashView | undefined;
    expect(v?.toolCommands?.[0]?.label).toBe("github/search_issues");
    expect(v?.output).toContain("#412");
  });
});
