import { afterAll, beforeAll, expect, test } from "bun:test";
import { getRoute } from "@/core";
import type { PullSetSummary } from "@/core/gen";
import { coreStore } from "@/core/store/store";
import { reviewAgent } from "./reviewAgent";

const realWindow = globalThis.window;
beforeAll(() => {
  globalThis.window = { location: { hash: "" } } as never;
});
afterAll(() => {
  if (realWindow === undefined) Reflect.deleteProperty(globalThis, "window");
  else globalThis.window = realWindow;
  coreStore.setState({ hosts: {} });
});

const set = (id: string, agentId: string, over: Partial<PullSetSummary> = {}): PullSetSummary => ({
  id,
  agentId,
  agentName: agentId,
  title: id,
  repo: "o/r",
  status: "review",
  version: 1,
  numbers: [163],
  reviewed: 0,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

test("an agent's work is judged on the pull request it reviewed for the user while that waits, else in its worktree", () => {
  const theirs = { request: { author: "maya", askedAt: 0 } };
  const sets = [set("asked", "a", theirs), set("own", "b"), set("approved", "c", { status: "dismissed", request: { ...theirs.request, approved: { at: 1 } } })];
  coreStore.setState({ hosts: { forge: { state: { info: { pulls: { rev: 1, sets } } } } } as never });
  const opened = (id: string) => {
    reviewAgent({ hostId: "forge", id, workspaceId: `w-${id}` });
    return getRoute();
  };
  expect(opened("a")).toEqual({ name: "pulls", hostId: "forge", setId: "asked" });
  // Its own pull requests are only part of its work: the worktree's Review commits and ships the rest.
  expect(opened("b")).toMatchObject({ name: "review", workspaceId: "w-b" });
  expect(opened("c")).toMatchObject({ name: "review", workspaceId: "w-c" });
});
