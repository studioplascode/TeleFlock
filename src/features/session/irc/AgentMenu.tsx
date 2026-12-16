import { ExternalLink, ListFilter, Network, Send } from "lucide-react";
import { parseAgentKey } from "@/core";
import type { Subagent } from "@/core/gen";
import { DropdownMenuItem } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { useSessionUi } from "../state";
import { SUB_LABEL } from "../subagents/Subagents";
import type { ChatAgent } from "./chat";
import { openMesh } from "./meshStore";

/**
 * A board agent's menu (its name on a row, its row under Members): only its messages; a subagent
 * also opens, or takes a message; an agent of another omp instance opens its TeleFlock session
 * and its conversations on the host's agent mesh.
 */
export function AgentMenuItems({ who, agentKey, onFilter, onMessage }: { who: ChatAgent; agentKey: string; onFilter: (id: string) => void; onMessage: (sub: Subagent) => void }) {
  const sub = who.sub;
  const peer = who.peer;
  return (
    <>
      <DropdownMenuItem icon={<ListFilter />} onSelect={() => onFilter(who.id)}>
        Only {who.kind === "user" ? "your" : `${who.label}'s`} messages
      </DropdownMenuItem>
      {sub && (
        <>
          <DropdownMenuItem icon={<ExternalLink />} onSelect={() => useSessionUi.getState().openSubagent(agentKey, sub.id)}>
            Open {who.label} · {SUB_LABEL[sub.status]}
          </DropdownMenuItem>
          <DropdownMenuItem icon={<Send />} onSelect={() => onMessage(sub)}>
            Message {who.label}
          </DropdownMenuItem>
        </>
      )}
      {peer && (
        <>
          {peer.agentKey && (
            <DropdownMenuItem icon={<ExternalLink />} onSelect={() => openAgent(peer.agentKey as string)}>
              Open {peer.name}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem icon={<Network />} onSelect={() => openMesh(parseAgentKey(agentKey).hostId, { pid: peer.pid })}>
            Conversations on the agent mesh
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}
