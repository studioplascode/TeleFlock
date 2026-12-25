import { describe, expect, test } from "bun:test";
import { priorityLine } from "./priority";

describe("priorityLine", () => {
  test("names what runs above what the agents run", () => {
    expect(priorityLine({ raised: ["TeleFlock", "SSH server", "Tailscale", "herdr", "omp"], checkedAt: 1 })).toEqual({
      text: "Kept responsive: TeleFlock, SSH server, Tailscale, herdr and omp run above what the agents run",
      note: undefined,
      raised: true,
    });
    expect(priorityLine({ raised: ["TeleFlock"], note: "needs root to raise the SSH server and Tailscale", checkedAt: 1 })).toEqual({
      text: "Kept responsive: TeleFlock runs above what the agents run",
      note: "needs root to raise the SSH server and Tailscale",
      raised: true,
    });
  });

  test("reads the lists of hosts that raise neither herdr nor omp", () => {
    expect(priorityLine({ raised: ["TeleFlock", "SSH server", "Tailscale"], checkedAt: 1 })?.text).toBe(
      "Kept responsive: TeleFlock, SSH server and Tailscale run above what the agents run",
    );
  });

  test("says why when nothing could be raised", () => {
    expect(priorityLine({ raised: [], note: "needs root to raise TeleFlock, the SSH server and Tailscale", checkedAt: 1 })).toEqual({
      text: "Nothing is kept above what the agents run",
      note: "needs root to raise TeleFlock, the SSH server and Tailscale",
      raised: false,
    });
    expect(priorityLine({ raised: [], checkedAt: 1 })?.note).toBe("nothing could be raised");
  });

  test("hosts before 0.9.5 show nothing", () => {
    expect(priorityLine(undefined)).toBeNull();
  });
});
