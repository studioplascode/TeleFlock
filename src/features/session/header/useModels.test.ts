import { afterEach, describe, expect, test } from "bun:test";
import { apiError, core } from "@/core";
import type { ModelCatalog } from "@/core/gen";
import { fetchModels, forgetModels, mergeRoles, useCatalogs } from "./useModels";

const realHost = core.host;
const realNow = Date.now;
afterEach(() => {
  core.host = realHost;
  Date.now = realNow;
});

const catalog = (id: string, refreshing?: true): ModelCatalog => ({ models: [{ provider: "mock", id, thinking: [] }], roles: [], ...(refreshing ? { refreshing } : {}) });
/** The models a picker of `hostId` shows now. */
const shown = (hostId: string) => useCatalogs.getState()[hostId]?.catalog?.models.map((m) => m.id);

interface Ask {
  resolve(catalog: ModelCatalog): void;
  reject(e: unknown): void;
}
/** A host whose `host.models` answers when the test says so: the asks that wait, the `waitMs` each came with. */
function omp(): { waits: (number | undefined)[]; asked: Ask[] } {
  const waits: (number | undefined)[] = [];
  const asked: Ask[] = [];
  core.host = (() => ({
    call: (_method: string, params: { waitMs?: number }) => {
      waits.push(params.waitMs);
      // Executor form: tsconfig lib is ES2023, so Promise.withResolvers is not typed.
      return new Promise<ModelCatalog>((resolve, reject) => asked.push({ resolve, reject }));
    },
  })) as unknown as typeof core.host;
  return { waits, asked };
}

/** What the pickers show changes. */
function told(): Promise<void> {
  return new Promise((resolve) => {
    const off = useCatalogs.subscribe(() => {
      off();
      resolve();
    });
  });
}

describe("the hosts' model catalogs", () => {
  test("the host's last catalog shows at once, the newer one takes its place in every picker", async () => {
    const host = omp();
    const [first, second] = [fetchModels("m1"), fetchModels("m1")];
    const old = told();
    host.asked.shift()?.resolve(catalog("old", true));
    await old;
    expect(shown("m1")).toEqual(["old"]);
    host.asked.shift()?.resolve(catalog("new"));
    // Whoever needs the newest one gets that; two pickers asked once.
    expect((await first).models[0]?.id).toBe("new");
    expect(shown("m1")).toEqual(["new"]);
    expect(await second).toBe(await first);
    expect(host.waits).toEqual([0, 20_000]);
  });

  test("past five minutes the known catalog stays on screen while it is read again, and when that fails", async () => {
    const host = omp();
    const first = fetchModels("m2");
    host.asked.shift()?.resolve(catalog("a"));
    await first;
    expect(await fetchModels("m2")).toBe(await first);
    expect(host.waits.length).toBe(1);
    const t0 = realNow();
    Date.now = () => t0 + 6 * 60_000;
    const failing = fetchModels("m2");
    expect(shown("m2")).toEqual(["a"]);
    host.asked.shift()?.reject(apiError("omp_error", "omp models failed"));
    await expect(failing).rejects.toMatchObject({ code: "omp_error" });
    expect(shown("m2")).toEqual(["a"]);
    const again = fetchModels("m2");
    host.asked.shift()?.resolve(catalog("b"));
    await again;
    expect(shown("m2")).toEqual(["b"]);
  });

  test("an answer asked for before the accounts changed is not taken for the new one", async () => {
    const host = omp();
    const before = fetchModels("m3");
    forgetModels("m3");
    const after = fetchModels("m3");
    host.asked.shift()?.resolve(catalog("unlinked account's"));
    expect((await before).models[0]?.id).toBe("unlinked account's");
    expect(shown("m3")).toBeUndefined();
    host.asked.shift()?.resolve(catalog("what is left"));
    await after;
    expect(shown("m3")).toEqual(["what is left"]);
  });
});

describe("mergeRoles", () => {
  const host = [
    { role: "default", model: "mock/lab-1" },
    { role: "smol", model: "mock/lab-1" },
  ];

  test("an agent's own role replaces the host's model, in the host's order", () => {
    expect(mergeRoles(host, { smol: "mock/lab-2:low" })).toEqual([
      { role: "default", model: "mock/lab-1" },
      { role: "smol", model: "mock/lab-2:low" },
    ]);
  });

  test("a role only the agent has comes after the host's; no own roles leaves the host's", () => {
    expect(mergeRoles(host, { designer: "mock/lab-3" }).map((r) => r.role)).toEqual(["default", "smol", "designer"]);
    expect(mergeRoles(host, {})).toEqual(host);
  });
});
