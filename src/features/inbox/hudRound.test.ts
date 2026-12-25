import { beforeEach, describe, expect, test } from "bun:test";
import { give, useGivenAnswers } from "./given";
import { follow, type HudRound, hudQueue, moved, onScreen, startRound } from "./hudRound";

/** Three agents wait, oldest question first. The host pushes `asks`; answers given here go through `answer`. */
function hud(selected: string | null = null) {
  const asks = new Map([
    ["ada", "q-ada"],
    ["bo", "q-bo"],
    ["cy", "q-cy"],
  ]);
  const request = (k: string) => asks.get(k);
  const queue = () => hudQueue([...asks.keys()], request, useGivenAnswers.getState().byAgent);
  let round: HudRound = startRound(queue(), selected);
  const look = () => {
    round = follow(round, queue(), request);
    return onScreen(round, queue());
  };
  /** Answers the question on screen; the returned function is the host's answer (whether it got through). */
  const answer = (goesOn = false) => {
    const key = look() as string;
    let host: (ok: boolean) => void = () => {};
    const sent = new Promise<boolean>((resolve) => {
      host = resolve;
    });
    const done = give(key, { requestId: asks.get(key) as string, by: "option:yes", label: "Yes", goesOn }, sent);
    return async (ok: boolean) => {
      host(ok);
      await done;
    };
  };
  return {
    asks,
    look,
    answer,
    queue,
    move: (d: 1 | -1) => {
      round = moved(round, queue(), d);
      return look();
    },
    answered: () => round.gone - round.back,
  };
}

beforeEach(() => useGivenAnswers.setState({ byAgent: {} }));

describe("the Answer-next HUD's order", () => {
  test("an answer moves on at once, before the host has it", async () => {
    const h = hud();
    expect(h.look()).toBe("ada");
    const host = h.answer();
    expect(h.look()).toBe("bo");
    expect(h.queue()).toEqual(["bo", "cy"]);
    expect(h.answered()).toBe(1);
    // taken: its question goes from the inbox with the host's next state, and nothing moves on screen
    await host(true);
    expect(h.look()).toBe("bo");
    h.asks.delete("ada");
    expect(h.look()).toBe("bo");
    expect(h.answered()).toBe(1);
  });

  test("a failed answer brings its question back next, after the one on screen", async () => {
    const h = hud();
    const ada = h.answer();
    expect(h.look()).toBe("bo");
    await ada(false);
    // the question being read stays
    expect(h.look()).toBe("bo");
    expect(h.answered()).toBe(0);
    h.answer();
    expect(h.look()).toBe("ada");
    h.answer();
    expect(h.look()).toBe("cy");
    expect(h.answered()).toBe(2);
  });

  test("a failed answer comes back after the last question too: all clear was wrong", async () => {
    const h = hud();
    h.answer();
    h.look();
    h.answer();
    h.look();
    const cy = h.answer();
    expect(h.look()).toBeNull();
    await cy(false);
    expect(h.look()).toBe("cy");
    expect(h.answered()).toBe(2);
  });

  test("a form's next question stays with its agent; the others are a move away meanwhile", async () => {
    const h = hud();
    const host = h.answer(true);
    expect(h.look()).toBe("ada");
    expect(h.move(1)).toBe("bo");
    expect(h.move(-1)).toBe("ada");
    await host(true);
    h.asks.set("ada", "q-ada-2");
    expect(h.look()).toBe("ada");
    expect(h.answered()).toBe(0);
  });

  test("an agent that asks something new after its answer waits its turn, and its answer still counts", async () => {
    const h = hud();
    await h.answer()(true);
    expect(h.look()).toBe("bo");
    h.asks.delete("ada");
    h.look();
    h.asks.set("ada", "q-ada-2");
    expect(h.look()).toBe("bo");
    expect(h.queue()).toEqual(["bo", "cy", "ada"]);
    h.answer();
    expect(h.look()).toBe("cy");
    expect(h.answered()).toBe(2);
  });

  test("starts at the selected agent when it waits, else at the oldest question", () => {
    expect(hud("cy").look()).toBe("cy");
    expect(hud("gone").look()).toBe("ada");
  });
});
