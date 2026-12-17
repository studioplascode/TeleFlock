import { createContext, useContext, useMemo } from "react";
import { useCore } from "@/core";
import { isChat } from "@/core/chats";
import { SessionCtx } from "@/features/session/context";
import type { RefScope } from "./store";

/** The scope of the references in a subtree, where it isn't a session's (Dispatch's composer, a thread). */
export const RefScopeCtx = createContext<RefScope | null>(null);

const SEP = "\u0000";

/** `hostId\0cwd` as one primitive: a stable selector result while the agent's other facts move. */
function parse(raw: string | null): RefScope | null {
  if (!raw) return null;
  const [hostId = "", cwd = ""] = raw.split(SEP);
  return { hostId, cwd };
}

/** An agent's references are looked up in its own checkout (its worktree); a chat has none. */
export function useAgentRefScope(agentKey: string | null | undefined): RefScope | null {
  const raw = useCore((s) => {
    const a = agentKey ? s.agents[agentKey] : undefined;
    return a?.cwd && !isChat(a) ? `${a.hostId}${SEP}${a.cwd}` : null;
  });
  return useMemo(() => parse(raw), [raw]);
}

/** A host and folder as a scope (null without either), stable across renders. */
export function useFolderRefScope(hostId: string | null | undefined, cwd: string | null | undefined): RefScope | null {
  return useMemo(() => (hostId && cwd ? { hostId, cwd } : null), [hostId, cwd]);
}

/** Where the references rendered here are looked up: the subtree's own scope, else its session agent's checkout. */
export function useRefScope(): RefScope | null {
  const own = useContext(RefScopeCtx);
  const session = useContext(SessionCtx);
  const agent = useAgentRefScope(own ? null : session?.key);
  return own ?? agent;
}
