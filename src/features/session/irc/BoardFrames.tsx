import { MessagesSquare } from "lucide-react";
import { parseAgentKey, useAgent } from "@/core";
import { cn, useIsMobile } from "@/design";
import { FullscreenFrame, FullTitle } from "@/features/shell/FullscreenFrame";
import { SplitHeaderRow } from "@/features/shell/SplitHeaderRow";
import { closeBoardFull, showBoardFull, useBoardUi } from "./boardUi";
import { MessageBoard } from "./MessageBoard";

/** The message board beside its session (`SplitState` kind `agentChat`): the shared header row, then the board. */
export function AgentChatSplit({ agentKey }: { agentKey: string }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <SplitHeaderRow
        icon={<MessagesSquare className="size-4 text-mute" />}
        agentKey={agentKey}
        title="Agent chat"
        hostId={parseAgentKey(agentKey).hostId}
        onExpand={() => showBoardFull(agentKey)}
        expandLabel="Full screen"
      />
      <MessageBoard agentKey={agentKey} mobile={false} />
    </div>
  );
}

/** The message board over the whole app (phones: always; desktop: from the panel or in focus mode). */
export function AgentChatFull({ agentKey }: { agentKey: string }) {
  const mobile = useIsMobile();
  const agent = useAgent(agentKey);
  const open = useBoardUi((s) => s.full === agentKey);
  // Messages read best in a column; the graph spreads over the whole width.
  const graph = useBoardUi((s) => s.tab[agentKey] === "graph");
  return (
    <FullscreenFrame open={open} onClose={closeBoardFull} label={`Agent chat${agent ? ` · ${agent.name}` : ""}`} icon={<MessagesSquare className="size-4 shrink-0 text-mute" />} title={<FullTitle agentKey={agentKey}>Agent chat</FullTitle>}>
      <div className={cn("mx-auto flex min-h-0 w-full flex-1 flex-col", !mobile && !graph && "max-w-[1040px]")}>
        <MessageBoard agentKey={agentKey} mobile={mobile} />
      </div>
    </FullscreenFrame>
  );
}
