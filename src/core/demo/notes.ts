import type { Agent } from "../gen";
import { apiError } from "../errors";
import { NOTE_MAX, noteLength, tidyNote } from "../notes";

/*
 * The user's notes on agents (tf-hostd's `state/agent_notes.rs`, architecture §3.5 "Notes"): `agent.setNote` on forge, for
 * every agent of its board, parked ones too. The note sits on the simulated agent, so it stays through Mark done and a
 * resume under a new id. studio-pc plays a tf-hostd before 0.10.2: no notes, `unknown_method`.
 */

const MIN = 60_000;

/** forge's notes when the demo opens: one per lane, from a few words to more than a card shows. */
const SEEDS: { agentId: string; text: string; ago: number; by: string }[] = [
  { agentId: "kanban", text: "show Mia on Thursday", ago: 95 * MIN, by: "Pixel 9" },
  { agentId: "push", text: "waiting for Tom's answer", ago: 4 * MIN, by: "Pixel 9" },
  {
    agentId: "reconnect",
    text: "Merge after Friday's release, not before.\nJonas wants to try it on the hotel wifi first: he is back on Monday.\nThen tell the Android people, their build still pins the old ssh crate.",
    ago: 26 * 60 * MIN,
    by: "Desk",
  },
  { agentId: "gobump", text: "CI image needs Go 1.25 too, ops ticket 481", ago: 31 * MIN, by: "Desk" },
];

/** The notes the board opens with. `agents`: forge's, by id. */
export function seedNotes(agentOf: (id: string) => Agent | undefined, now: number): void {
  for (const { agentId, text, ago, by } of SEEDS) {
    const agent = agentOf(agentId);
    if (agent) agent.note = { text, at: now - ago, by };
  }
}

/** `agent.setNote`, as the host takes it. */
export function setNote(agent: Agent, raw: string, now: number, by: string): void {
  const text = tidyNote(raw);
  const n = noteLength(text);
  if (n > NOTE_MAX) throw apiError("invalid_params", `a note holds ${NOTE_MAX} characters, this one has ${n}`);
  if (text === (agent.note?.text ?? "")) return;
  agent.note = text ? { text, at: now, by } : undefined;
}
