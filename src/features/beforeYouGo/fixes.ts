import { core, parseAgentKey, toApiError } from "@/core";
import type { AwayPlanItem, ModelPreset } from "@/core/gen";
import { presetFields, sessionMaps } from "@/features/agentRoles/presets";

/*
 * The existing actions Before you go's rows use that have no shared helper yet (architecture
 * §6.35): a model preset on running agents, the hosts' Away window, auto-resume on.
 */

/** Why a call failed, in the host's words (its hint after a dash). */
function why(e: unknown): string {
  const err = toApiError(e);
  return err.hint ? `${err.message} — ${err.hint}` : err.message;
}

/**
 * Puts each agent on `preset` for the rest of its session, as "Roles (this session)…" applies one:
 * its main model becomes the session's Default role, its roles and chains replace the agent's own
 * (`agent.getRoleModels` → `sessionMaps` → `agent.setRoleModels`). Returns why each that failed did.
 */
export async function switchPreset(keys: readonly string[], preset: ModelPreset): Promise<Record<string, string>> {
  const failed: Record<string, string> = {};
  await Promise.all(
    keys.map(async (key) => {
      const { hostId, agentId } = parseAgentKey(key);
      try {
        const cur = await core.host(hostId).call("agent.getRoleModels", { agentId });
        const { roles, chains } = sessionMaps(presetFields(preset), cur.host.default);
        await core.host(hostId).call("agent.setRoleModels", { agentId, roleModels: roles, fallbackChains: chains });
      } catch (e) {
        failed[key] = toApiError(e).code === "unsupported" ? "its TeleFlock bridge is too old: restart the agent" : why(e);
      }
    }),
  );
  return failed;
}

/**
 * Away until on each host for the next `secs` (`host.awaySet`), with the plan Before you go made for
 * it; `secs` undefined: back now. Returns why each host that failed did.
 */
export async function setAway(hostIds: readonly string[], secs: number | undefined, plans?: Readonly<Record<string, AwayPlanItem[]>>): Promise<Record<string, string>> {
  const failed: Record<string, string> = {};
  await Promise.all(
    hostIds.map(async (hostId) => {
      try {
        await core.host(hostId).call("host.awaySet", secs === undefined ? {} : { secs, plan: plans?.[hostId] ?? [] });
      } catch (e) {
        failed[hostId] = why(e);
      }
    }),
  );
  return failed;
}

/** Auto-resume on for the host (`host.autoResumeSet`): agents stopped by a limit go on once it resets. */
export async function turnOnAutoResume(hostId: string): Promise<string | null> {
  try {
    await core.host(hostId).call("host.autoResumeSet", { enabled: true });
    return null;
  } catch (e) {
    return why(e);
  }
}
