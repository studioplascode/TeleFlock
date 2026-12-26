import { useEffect, useState } from "react";
import { core, parseAgentKey, toApiError } from "@/core";
import { useWindowVisible, watchNear } from "@/design";

/** Each look keeps the tree current on the host for 30 s (tf-hostd `TREE_LOOK`). */
const LOOK_EVERY_MS = 20_000;

/** What the host said to the latest look at a session's tree. */
interface Said {
  agentKey: string;
  error?: string;
  /** A host before 0.10.3: it does not know the call, and sends the tree unasked. */
  older?: boolean;
}

/**
 * Has the host keep a session's tree current while `body` (the open Session tree card's) is on screen: omp goes through
 * the whole session for its tree, so a host does that only while somebody looks. `loading`: a session without a tree
 * gets one (it comes with the session's meta), unless `error` says why not.
 */
export function useTreeWatch(agentKey: string, body: HTMLElement | null): { loading: boolean; error?: string } {
  const visible = useWindowVisible();
  const [onScreen, setOnScreen] = useState(false);
  const [latest, setLatest] = useState<Said>();
  const said = latest?.agentKey === agentKey ? latest : undefined;

  useEffect(() => {
    if (!body) return;
    const stop = watchNear(body, "0px", setOnScreen);
    return () => {
      stop();
      setOnScreen(false);
    };
  }, [body]);

  const looking = onScreen && visible && !said?.older;
  useEffect(() => {
    if (!looking) return;
    const { hostId, agentId } = parseAgentKey(agentKey);
    let on = true;
    const say = (next: Omit<Said, "agentKey">) => {
      if (on) setLatest((was) => (was?.agentKey === agentKey && was.error === next.error && was.older === next.older ? was : { agentKey, ...next }));
    };
    const look = () =>
      core.host(hostId).call("session.watchTree", { agentId }).then(
        () => say({}),
        (e) => {
          const { code, message } = toApiError(e);
          say(code === "unknown_method" ? { older: true } : { error: message });
        },
      );
    void look();
    const timer = window.setInterval(() => void look(), LOOK_EVERY_MS);
    return () => {
      on = false;
      clearInterval(timer);
    };
  }, [looking, agentKey]);

  return { loading: !said?.older && !said?.error, error: said?.error };
}
