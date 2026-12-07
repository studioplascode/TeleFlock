/**
 * The demo host's secrets for agents (tf-hostd §3.38): `agent.secretSend` stores a value's size and
 * note for the agent's session and tells the agent with tf-hostd's message (its path, omp's
 * placeholder, how to use it unread); `agent.secrets` / `agent.secretDelete` list and delete; an
 * agent's `request_secret` answered in the app lands here with its text taken off before the demo
 * agent sees the answer. No value is kept: only its length.
 */
import type { Delivery, SecretInfo, SecretList } from "@/core/gen";
import { apiError } from "../errors";

export interface SecretsSim {
  agentId: string;
  sessionId: string;
  secretList: SecretInfo[];
}

export interface DemoSecretsEnv {
  sim(agentId: unknown): SecretsSim;
  prompt(p: { agentId: string; text: string; images: never[]; delivery: Delivery }): unknown;
  metaChanged(agentId: string): void;
  now(): number;
}

const HOME = "/home/demo/.teleflock";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const placeholder = (name: string) => `$$TF${name.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 30)}_K7Q2M9X4R1ZB:M$$`;

/** Stores `name` for `sim` (any case replaces it); returns the listing and whether one was replaced. */
export function storeDemoSecret(sim: SecretsSim, name: string, size: number, source: SecretInfo["source"], note: string | undefined, at: number): { secret: SecretInfo; replaced: boolean } {
  const before = sim.secretList.length;
  sim.secretList = sim.secretList.filter((s) => s.name.toLowerCase() !== name.toLowerCase());
  const secret: SecretInfo = { name, path: `${HOME}/secrets/${sim.sessionId}/${name}`, size, created: at, source, ...(note ? { note } : {}) };
  sim.secretList.push(secret);
  return { secret, replaced: sim.secretList.length === before };
}

export class DemoSecrets {
  constructor(private readonly env: DemoSecretsEnv) {}

  private list(sim: SecretsSim): SecretList {
    return { sessionId: sim.sessionId, dir: `${HOME}/secrets/${sim.sessionId}`, secrets: [...sim.secretList], masking: "omp" };
  }

  call(method: string, p: Record<string, unknown>): unknown {
    if (method === "agent.secrets") return this.list(this.env.sim(p.agentId));
    if (method === "agent.secretDelete") {
      const sim = this.env.sim(p.agentId);
      if (!sim.secretList.some((s) => s.name === p.name)) throw apiError("not_found", `this session has no secret ${String(p.name)}`);
      sim.secretList = sim.secretList.filter((s) => s.name !== p.name);
      this.env.metaChanged(sim.agentId);
      return this.list(sim);
    }
    if (method !== "agent.secretSend") return undefined;
    const sim = this.env.sim(p.agentId);
    const name = typeof p.name === "string" ? p.name : "";
    const value = typeof p.value === "string" ? p.value : "";
    if (!NAME_RE.test(name)) throw apiError("invalid_params", `\`${name}\` is not a secret name`, { hint: "Letters, digits, `.`, `_` and `-`, starting with a letter or a digit, at most 48 characters" });
    if (!value) throw apiError("invalid_params", "the secret is empty");
    const note = typeof p.note === "string" && p.note.trim() ? p.note.trim() : undefined;
    const { secret, replaced } = storeDemoSecret(sim, name, new TextEncoder().encode(value).length, "sent", note, this.env.now());
    this.env.metaChanged(sim.agentId);
    const text = [
      `TeleFlock: the user sent you a secret, ${name}${note ? ` (their note: ${note}).` : "."}`,
      `Its value is in the file ${secret.path} (${secret.size} bytes, readable by this user only)${replaced ? "; it replaces the one sent under that name before." : "."}`,
      // omp shows its placeholder in the user's message as a reference to the secret (`@s:<id>`, lab: omp 19.4.8).
      `omp hides the value from you: tool output shows @s:tf.${name.toLowerCase()} in its place, and @s:tf.${name.toLowerCase()} in the arguments of a bash command (or another of omp's own tools) becomes the value when it runs.`,
      'Use it without reading it: hand the file to the one command that needs it, e.g. `docker login -u USER --password-stdin < FILE`, `curl -H "Authorization: Bearer $(cat FILE)" URL`, or `TOKEN="$(cat FILE)" some-command` in that same command. Never print, echo, cat or log it, and never copy it into other files, commits, messages or other agents.',
    ].join("\n");
    this.env.prompt({ agentId: sim.agentId, text, images: [], delivery: (p.deliver as Delivery) ?? "auto" });
    return { secret, placeholder: placeholder(name), masking: "omp", replaced };
  }
}

const hosts = new WeakMap<object, DemoSecrets>();
/** The demo host's secrets (one per host). */
export function demoSecrets(host: object, env: DemoSecretsEnv): DemoSecrets {
  let s = hosts.get(host);
  if (!s) hosts.set(host, (s = new DemoSecrets(env)));
  return s;
}

/** The secrets side of a demo agent (its omp session id, its list). */
export function simSecrets(sim: { agent: { id: string; omp?: { sessionId?: string } }; secretList: SecretInfo[] }): SecretsSim {
  return {
    agentId: sim.agent.id,
    sessionId: sim.agent.omp?.sessionId ?? sim.agent.id,
    get secretList() {
      return sim.secretList;
    },
    set secretList(v) {
      sim.secretList = v;
    },
  };
}
