import { useEffect } from "react";
import { agentKey, getRoute, useUi } from "@/core";
import { retrySubagent, retryTurn } from "./actions";
import { resumeTargetAt } from "./target";
import { isResumeKey } from "./words";

/**
 * omp's retry keys, F5 and Alt+R, anywhere in the window (mounted once, in `App`): they resume the
 * agent or subagent focus is on ([`resumeTargetAt`]; else the open session's agent, or the board's
 * selected card), as omp's F5 does for the session its terminal shows: the failed or stopped turn
 * runs again, or the provider request in flight is sent again. They `preventDefault()` whenever
 * they act (the webview never reloads: WebView2 binds F5 to reload) and run even where no Resume
 * shows: the answer then says why, like omp's "Nothing to retry". A terminal keeps them for the
 * program in it, the embedded browser keeps F5 for its page (both handle the key themselves).
 */
export function useResumeKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !isResumeKey(e)) return;
      const route = getRoute();
      const context = route.name === "agent" ? agentKey(route.hostId, route.agentId) : route.name === "board" ? useUi.getState().selectedKey : null;
      const t = resumeTargetAt(e.target instanceof Element ? e.target : null, e.key !== "F5", context);
      if (!t) return;
      e.preventDefault();
      if (e.repeat) return;
      void (t.subagent ? retrySubagent(t.key, t.subagent) : retryTurn(t.key));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
