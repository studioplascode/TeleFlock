import { ArrowDownLeft, ArrowUpRight, ChevronDown, CircleX, Megaphone, MessagesSquare, Network, Reply, Sparkles } from "lucide-react";
import { type CSSProperties, createContext, type ReactNode, useContext, useState } from "react";
import { type IrcEntry, parseAgentKey, useAgent, useSession } from "@/core";
import type { IrcMessage, Subagent } from "@/core/gen";
import { AgentGlyph, agentGlyphTheme, cn, formatAge, Spinner, Tooltip, useNow } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { SessionCtx } from "../context";
import { Markdown } from "../markdown/Markdown";
import { useSessionUi } from "../state";
import { SUB_STATUS } from "../subagents/Subagents";
import { deliveryOf, deliveryTip, MAIN, rowReceipts } from "./chat";
import { DeliveryState } from "./DeliveryState";
import { failureText, parseMeshAddress, type PeerWho, peerTip, queuedNote } from "./mesh";
import { openMesh, usePeerOf } from "./meshStore";
import { useChatPeers, useLoggedSend } from "./store";

/**
 * Name of the agent whose transcript is rendering. Defaults to the session's agent; a subagent
 * transcript (e.g. inside the subagent viewer) provides the subagent's name.
 */
export const IrcSelfCtx = createContext<string | null>(null);

function useIrcSelf(): string {
  const own = useContext(IrcSelfCtx);
  const session = useContext(SessionCtx);
  const agent = useAgent(session?.key ?? "");
  return own ?? agent?.name ?? "this agent";
}

/** The session's subagent an IRC peer id names (omp ids are the subagent ids; names as fallback). */
function usePeerSub(agentKey: string, peer: string): Subagent | undefined {
  const { meta } = useSession(agentKey);
  return meta?.subagents.find((s) => s.id === peer) ?? meta?.subagents.find((s) => s.name === peer);
}

/** An agent of another omp instance the peer id names (`5894`, `5894/Scout`): who it is, by the log's peer table, the host's agents and omp's label. */
function useMeshPeer(agentKey: string, m: IrcMessage): PeerWho | undefined {
  const mesh = parseMeshAddress(m.peer) !== undefined;
  const peers = useChatPeers(mesh ? agentKey : "");
  const peerOf = usePeerOf(agentKey, peers, mesh);
  return mesh ? peerOf(m.peer, m.peerLabel ?? undefined) : undefined;
}

/** Peer tint: the peer's glyph gradient at low alpha, so a conversation reads by colour. */
function peerTint(peer: string, strength = 1): CSSProperties {
  const t = agentGlyphTheme(peer);
  return {
    backgroundImage: `linear-gradient(135deg, color-mix(in oklab, ${t.from} ${Math.round(15 * strength)}%, color-mix(in srgb, var(--color-tile-1) 72%, transparent)), color-mix(in oklab, ${t.to} ${Math.round(9 * strength)}%, color-mix(in srgb, var(--color-tile-1) 72%, transparent)))`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${t.from} ${Math.round(34 * strength)}%, transparent), var(--shadow-d1)`,
  };
}

/**
 * Delivery line for an outbound send: sending / delivered / queued / woke it / not delivered.
 * omp's `injected` (queued for a busy recipient) shows as delivered only once the session's agent
 * chat log says the recipient's transcript has it; `peerName`: the recipient as the bubble names it.
 */
function Delivery({ entry, peerName }: { entry: IrcEntry; peerName: string }) {
  const session = useContext(SessionCtx);
  // omp's id of the agent whose transcript this is: the sender.
  const from = useContext(IrcSelfCtx) ?? MAIN;
  const { status, message } = entry;
  // The log is read only for a send omp queued (or one this omp wrote no receipts for).
  const asks = status === "ok" && (message.receipts.length === 0 || message.receipts.some((r) => r.outcome === "injected"));
  const { logged, watch } = useLoggedSend(session?.key ?? "", asks ? { from, to: message.peer, text: message.text, at: entry.at } : undefined);
  const receipts = rowReceipts(message.receipts, logged);
  const d = deliveryOf({ receipts });
  if (status === "pending" || status === "running" || d.kind === "sending") {
    return (
      <span className="flex items-center gap-1 text-accent-hi">
        <Spinner size={10} label="sending" />
        sending
      </span>
    );
  }
  if (status === "error" || status === "aborted" || status === "denied" || d.kind === "failed") {
    const failure = failureText((d.kind === "failed" ? d.error : undefined) ?? entry.error);
    return (
      <Tooltip content={<span className="block whitespace-pre-line">{failure.tip ?? "Not delivered"}</span>}>
        <span className="flex min-w-0 items-center gap-1 text-error">
          <CircleX className="size-3 shrink-0" />
          <span className="truncate">{status === "denied" ? "denied" : status === "aborted" ? "cancelled" : failure.label}</span>
        </span>
      </Tooltip>
    );
  }
  if (d.kind === "none") return <span className="text-done">✓ sent</span>;
  const name = (id: string) => (id === message.peer ? peerName : id);
  const note = d.kind === "queued" && d.queued.length === 1 ? queuedNote(name(d.queued[0] as string)) : undefined;
  return <DeliveryState d={d} tip={deliveryTip(receipts, d, watch, name)} name={name} note={note} />;
}

/** Small tags: broadcast / parent / auto-relay / reply / via wait. */
function Tags({ message, viaWait }: { message: IrcMessage; viaWait: boolean }) {
  const tags: { icon: typeof Reply; label: string; tip: string }[] = [];
  if (message.broadcast) tags.push({ icon: Megaphone, label: "broadcast", tip: "Sent to every live peer (agent://all)" });
  if (message.fromParent) tags.push({ icon: ArrowDownLeft, label: "parent", tip: "From this agent's parent" });
  if (message.wakeRelay) tags.push({ icon: Sparkles, label: "auto-reply", tip: "omp relayed the peer's final answer when its turn ended" });
  if (message.replyTo) tags.push({ icon: Reply, label: "reply", tip: `Answers message ${message.replyTo}` });
  if (viaWait) tags.push({ icon: MessagesSquare, label: "via wait", tip: "Picked up by a wait call" });
  return (
    <>
      {tags.map(({ icon: Icon, label, tip }) => (
        <Tooltip key={label} content={tip}>
          <span className="flex items-center gap-1 rounded-full bg-ink/6 px-1.5 py-px text-[10px] font-bold tracking-wide text-ink-2 uppercase">
            <Icon className="size-2.5" />
            {label}
          </span>
        </Tooltip>
      ))}
    </>
  );
}

/** Peer name; opens the subagent viewer when the peer is one of this session's subagents. */
function PeerName({ peer, sub, onOpen, className }: { peer: string; sub?: Subagent; onOpen?: () => void; className?: string }) {
  const label = peer === "all" ? "everyone" : (sub?.name ?? peer);
  if (!sub || !onOpen) return <b className={cn("font-extrabold text-ink", className)}>{label}</b>;
  return (
    <button type="button" onClick={onOpen} className={cn("focus-ring relative touch-hit-tight rounded-[4px] font-extrabold text-ink underline-offset-2 hover:underline", className)} title={`Open ${label}`}>
      {label}
    </button>
  );
}

/**
 * An agent of another omp instance on this host: its name (opens its TeleFlock session), marked
 * as such, and the way to its conversations on the host's agent mesh.
 */
function MeshPeerName({ who, agentKey }: { who: PeerWho; agentKey: string }) {
  const name = who.agent ? `${who.agent} in ${who.name}` : who.name;
  const open = who.agentKey;
  return (
    <>
      {open ? (
        <button type="button" onClick={() => openAgent(open)} className="focus-ring relative touch-hit-tight rounded-[4px] font-extrabold text-ink underline-offset-2 hover:underline" title={`Open ${who.name}`}>
          {name}
        </button>
      ) : (
        <b className="font-extrabold text-ink">{name}</b>
      )}
      <Tooltip content={<span className="block max-w-72 whitespace-pre-line">{peerTip(who)}</span>}>
        <span className="rounded-full bg-omp/12 px-1.5 py-px text-[10px] font-bold text-accent-hi">agent on this host</span>
      </Tooltip>
      <Tooltip content="Every message between these agents (agent mesh)">
        <button
          type="button"
          onClick={() => {
            const { hostId, agentId } = parseAgentKey(agentKey);
            openMesh(hostId, { pid: who.pid, withAgent: agentId });
          }}
          className="focus-ring relative grid size-5 touch-hit-tight place-items-center rounded-[6px] text-mute hover:bg-ink/6 hover:text-ink"
          aria-label={`Conversations with ${who.name}`}
        >
          <Network className="size-3" />
        </button>
      </Tooltip>
    </>
  );
}

/** Long bodies (wake relays carry a peer's whole answer) start clamped. */
const CLAMP_CHARS = 700;

/**
 * One IRC message in the transcript, as a chat bubble on the left: an inbound one with the
 * sender's glyph ("Received"), an outbound one with the sending agent's ("Sent") and its delivery
 * state, so neither reads as the user's own prompt. An agent of another omp instance on this host
 * shows by name, marked, and opens. `withPrev` / `withNext`: neighbouring rows continue the same
 * conversation (same peer and direction), so the header and avatar fold.
 */
export function IrcBubble({ entry, withPrev = false, withNext = false }: { entry: IrcEntry; withPrev?: boolean; withNext?: boolean }) {
  const session = useContext(SessionCtx);
  const key = session?.key ?? "";
  const self = useIrcSelf();
  const m = entry.message;
  const out = m.direction === "out";
  const sub = usePeerSub(key, m.peer);
  const mesh = useMeshPeer(key, m);
  const [expanded, setExpanded] = useState(false);
  const now = useNow(30_000);
  const long = m.text.length > CLAMP_CHARS || m.text.split("\n").length > 14;
  const clamped = long && !expanded;
  // The session's single viewer (switches it when this bubble sits inside the viewer itself).
  const open = sub ? () => useSessionUi.getState().openSubagent(key, sub.id) : mesh?.agentKey ? () => openAgent(mesh.agentKey as string) : undefined;
  const viaWait = !out && entry.status != null;
  // The glyph's name: a peer instance's by its name (the colour its TeleFlock agent has everywhere).
  const peerGlyph = mesh ? (mesh.agent ?? mesh.name) : m.peer;
  const peerName = mesh ? (mesh.agent ? `${mesh.agent} in ${mesh.name}` : mesh.name) : (sub?.name ?? m.peer);
  const peerLabel = mesh ? <MeshPeerName who={mesh} agentKey={key} /> : <PeerName peer={m.peer} sub={sub} onOpen={open} />;

  const header: ReactNode = (
    // max-w-full: in its `items-start` column the row is as wide as its content, the delivery note's whole
    // unbroken line included; capped, the note wraps under and truncates instead of running past the screen.
    <div className="flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-1 text-[11px] font-semibold text-mute">
      <Tooltip content={out ? `${self} sent this to another agent (omp agent chat)` : `${self} got this from another agent (omp agent chat)`}>
        <span className={cn("flex items-center gap-1 text-[10px] font-extrabold tracking-[0.08em] uppercase", out ? "text-accent-hi" : "text-mute-2")}>
          {out ? <ArrowUpRight className="size-3" /> : <ArrowDownLeft className="size-3" />}
          {out ? "Sent" : "Received"}
        </span>
      </Tooltip>
      {out ? (
        <>
          <span className="text-ink-2">{self}</span>
          <span className="text-mute-2" aria-label="to">→</span>
          <AgentGlyph name={peerGlyph} size={16} />
          {peerLabel}
        </>
      ) : (
        <>
          {peerLabel}
          <span className="text-mute-2" aria-label="to">→</span>
          <span className="text-ink-2">{self}</span>
        </>
      )}
      <Tags message={m} viaWait={viaWait} />
      <span className="text-mute-2 tabular" title={new Date(entry.at).toLocaleString()}>
        · {formatAge(now - entry.at)}
      </span>
      {out && (
        <span className="min-w-0 text-[11px] font-bold">
          <Delivery entry={entry} peerName={peerName} />
        </span>
      )}
    </div>
  );

  const bubble = (
    <div
      className={cn(
        "relative max-w-[min(680px,86%)] overflow-hidden rounded-[18px] px-3.5 py-2 text-[13px] max-md:max-w-[92%] max-md:px-3",
        withPrev ? "rounded-tl-[8px]" : "rounded-tl-[5px]",
        withNext && "rounded-bl-[8px]",
        out && "border-l-2 border-dashed border-l-accent/60",
        out && (entry.status === "pending" || entry.status === "running") && "opacity-80",
      )}
      style={peerTint(peerGlyph, out ? 0.55 : 1)}
    >
      <div className={cn(clamped && "max-h-[220px] [mask-image:linear-gradient(#000_70%,transparent)]")}>
        {m.text.trim() ? <Markdown text={m.text} className="text-[13px] text-ink" /> : <span className="text-xs text-mute-2 italic">(empty)</span>}
      </div>
      {long && (
        <button type="button" onClick={() => setExpanded((e) => !e)} className="focus-ring relative mt-1 flex touch-hit items-center gap-1 rounded-[6px] text-[11px] font-bold text-accent-hi hover:underline">
          <ChevronDown className={cn("size-3 transition-transform", expanded && "rotate-180")} />
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );

  // The gutter: the sender's glyph (inbound: the peer, which opens; outbound: the agent whose transcript this is).
  const glyph = out ? (
    <AgentGlyph name={self} size={28} className="mt-[18px]" />
  ) : open ? (
    <button type="button" onClick={open} className="focus-ring pressable relative mt-[18px] touch-hit rounded-[9px]" aria-label={`Open ${peerName}`}>
      <AgentGlyph name={peerGlyph} size={28} status={sub ? SUB_STATUS[sub.status] : undefined} />
    </button>
  ) : (
    <AgentGlyph name={peerGlyph} size={28} className="mt-[18px]" />
  );
  return (
    // phones keep the glyph's 28 px column and close the gap instead (same look; the glyph no longer spills into the gap)
    <div className={cn("flex flex-row gap-2.5 max-md:gap-1.5", withPrev && "-mt-2 max-md:-mt-1")} data-irc={m.direction}>
      <div className="w-7 shrink-0">{!withPrev && glyph}</div>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        {!withPrev && header}
        {bubble}
      </div>
    </div>
  );
}
