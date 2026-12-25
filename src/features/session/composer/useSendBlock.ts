import { parseAgentKey, useAgent, useCore, useResuming, useSession } from "@/core";
import { useHerdrDown, useHostName } from "@/features/hosts/HerdrControls";
import { type SendBlock, sendBlock, type SendFrom } from "./sendBlock";

/** `sendBlock` for an agent as it stands now, for views of its session. */
export function useSendBlock(agentKey: string, from: SendFrom): SendBlock | undefined {
  const { hostId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const { meta } = useSession(agentKey);
  const phase = useCore((s) => s.status[hostId]?.phase);
  const herdr = useHerdrDown(hostId);
  const hostName = useHostName(hostId);
  const resuming = useResuming(agentKey);
  return sendBlock({ agent, hostName, phase, herdr, caps: meta?.caps, resuming }, from);
}
