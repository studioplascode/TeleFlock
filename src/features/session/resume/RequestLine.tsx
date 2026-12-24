import { useAgent, useCore } from "@/core";
import type { RequestTrace } from "@/core/gen";
import { cn, useNow } from "@/design";
import { Hint, HintLines } from "./Hint";
import { replyShows, requestDetails, requestLine, type RequestLineWords } from "./requestWords";

/**
 * omp's request line for the agent, by omp's rules (`requestLine`), a second at a time while a request is in flight;
 * null while omp shows none, and while the host is not connected (its last word would count as the provider's silence).
 */
export function useRequestLine(agentKey: string): (RequestLineWords & { request: RequestTrace }) | null {
  const agent = useAgent(agentKey);
  const online = useCore((s) => s.status[agent?.hostId ?? ""]?.phase === "online");
  const request = online && agent?.column === "running" ? agent.omp?.request : undefined;
  // A boolean, from the newest rows back to the request: a reply streaming in never renders this per token.
  const hasContent = useCore((s) => {
    const e = s.sessions[agentKey];
    return e !== undefined && request !== undefined && replyShows(e.itemIds.length, (i) => e.items[e.itemIds[i] ?? ""], request.startedAt);
  });
  const now = useNow(request ? 1000 : null);
  const words = request && requestLine(request, now, hasContent);
  return words ? { ...words, request } : null;
}

/** The line itself, in a row it shares or has to itself: one line, quiet, amber where omp warns; omp's details on hover or tap. */
export function RequestLine({ request, text, warn, className }: RequestLineWords & { request: RequestTrace; className?: string }) {
  return (
    // Its seconds are no news to a screen reader (the row around it is a live region).
    <span aria-live="off" data-testid="request-line" className={cn("flex min-w-0", warn ? "text-warn" : "text-mute", className)}>
      <Hint content={<RequestDetails request={request} />} className="touch-hit-row">
        <span className="block truncate tabular">{text}</span>
      </Hint>
    </span>
  );
}

function RequestDetails({ request }: { request: RequestTrace }) {
  return <HintLines lines={requestDetails(request, useNow(1000))} />;
}
