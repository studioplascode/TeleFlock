import { ArrowLeft, CircleX, ExternalLink, Hourglass, Network, RefreshCw, Reply } from "lucide-react";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import type { AgentMeshView, MeshMessage } from "@/core/gen";
import { AgentGlyph, agentGlyphTheme, Button, cn, CountBadge, formatAge, Spinner, Tabs, TabsContent, TabsList, TabsTrigger, Tooltip, useIsMobile, useNow, useTextZoom, useWindowVisible } from "@/design";
import { openAgent } from "@/features/board/agentActions";
import { useHostName } from "@/features/hosts/HerdrControls";
import { FullscreenFrame } from "@/features/shell/FullscreenFrame";
import { Markdown } from "../markdown/Markdown";
import { previewText } from "./chat";
import { textWidth, useBoxSize, useFontFamily } from "./measure";
import { endName, focusThread, instanceName, meshDelivery, type MeshEdge, meshGraph, type MeshThread, meshStateText, meshThreads, threadKey, threadUnread } from "./mesh";
import { meshLayout } from "./meshLayout";
import { closeMesh, useAgentMesh, useMeshSeen, useMeshUi, usePeerAgents } from "./meshStore";

/**
 * The host's agent mesh (architecture §6.17, host side §3.34): every message between omp
 * instances on the host, once, joined from both ends. Conversations per pair of instances (the
 * newest first, unread marked), each with its messages and what became of them; the instances
 * and whether each is in the mesh (and why not); who wrote to whom as a graph. Live: it follows
 * `HostInfo.agentMesh`. Full screen over the app, on phones one pane at a time.
 */

type MeshTab = "threads" | "agents" | "graph";

/** How the view names an instance, and the TeleFlock agent (key) that runs it. */
interface Names {
  instance(key: string): string;
  agentKey(key: string): string | undefined;
}

/** The glyph's name for an end: its subagent's id, else its instance's name (the colour its TeleFlock agent has). */
function glyphOf(end: MeshMessage["from"], names: Names): string {
  return end.agent === "Main" ? names.instance(end.instance) : end.agent;
}

function tint(name: string): CSSProperties {
  const t = agentGlyphTheme(name);
  return {
    backgroundImage: `linear-gradient(135deg, color-mix(in oklab, ${t.from} 13%, color-mix(in srgb, var(--color-tile-1) 72%, transparent)), color-mix(in oklab, ${t.to} 8%, color-mix(in srgb, var(--color-tile-1) 72%, transparent)))`,
    boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${t.from} 30%, transparent)`,
  };
}

/** The view over the whole app: mounted by the message board's overlay while a host's view is open. */
export function MeshFull({ hostId }: { hostId: string }) {
  const mobile = useIsMobile();
  const open = useMeshUi((s) => s.open === hostId);
  const host = useHostName(hostId);
  return (
    <FullscreenFrame
      open={open}
      onClose={closeMesh}
      label={`Agent mesh · ${host}`}
      icon={<Network className="size-4 shrink-0 text-mute" />}
      title={
        <>
          Agent mesh<span className="font-semibold text-mute"> · {host}</span>
        </>
      }
    >
      <MeshView hostId={hostId} mobile={mobile} />
    </FullscreenFrame>
  );
}

export function MeshView({ hostId, mobile }: { hostId: string; mobile: boolean }) {
  const mesh = useAgentMesh(hostId);
  const view = mesh.view;
  const agents = usePeerAgents(hostId);
  const [tab, setTab] = useState<MeshTab>("threads");
  const [picked, setPicked] = useState<string | null>(null);
  const threads = useMemo(() => (view ? meshThreads(view.messages) : []), [view]);
  const names = useMemo<Names>(() => {
    const byKey = new Map((view?.instances ?? []).map((i) => [i.key, i]));
    return {
      instance: (key) => instanceName(byKey.get(key), agents, key),
      agentKey: (key) => {
        const id = byKey.get(key)?.agentId;
        return id ? agents.find((a) => a.id === id)?.key : undefined;
      },
    };
  }, [view, agents]);

  // Opened from a session, a bubble or a name: its conversation.
  const focus = useMeshUi((s) => s.focus);
  useEffect(() => {
    if (!focus || !view) return;
    const key = focusThread(focus, threads, view.instances);
    if (key) {
      setPicked(key);
      setTab("threads");
    }
    useMeshUi.setState({ focus: null });
  }, [focus, view, threads]);

  // A computer shows the newest conversation until one is picked; a phone shows the list first.
  const current = threads.find((t) => t.key === picked) ?? (mobile ? undefined : threads[0]);
  const showThread = (key: string) => {
    setPicked(key);
    setTab("threads");
  };

  if (!mesh.info) {
    return <p className="mx-auto max-w-lg p-6 text-sm text-mute">This host runs a TeleFlock before 0.9.8: it doesn't follow omp's agent mesh. Update it to see the messages between its agents.</p>;
  }
  const instances = view?.instances ?? [];
  const joined = instances.filter((i) => i.mesh === "joined").length;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className={cn("shrink-0 text-[12px] text-mute", mobile ? "px-3 pt-1 pb-2" : "px-4 pb-2")}>
        omp agents on this host can write to each other across instances (<code className="text-[11px]">agent://&lt;pid&gt;</code>). Each message shows here once, with what became of it.
      </p>
      {mesh.error && (
        <div className="flex shrink-0 items-center gap-2 border-y border-line bg-ink/[0.025] px-3 py-1.5 text-[11.5px] text-mute" role="status">
          <span className="min-w-0 flex-1">Couldn't refresh: {mesh.error}</span>
          <Button size="sm" variant="ghost" icon={<RefreshCw />} className="h-6 px-2" onClick={mesh.refresh}>
            Retry
          </Button>
        </div>
      )}
      <Tabs value={tab} defaultValue="threads" onValueChange={(v) => setTab(v as MeshTab)} className="flex min-h-0 flex-1 flex-col">
        <TabsList aria-label="Agent mesh" className={cn("shrink-0", mobile ? "px-3" : "px-4")}>
          <TabsTrigger value="threads" badge={<span className="text-xs font-bold text-mute-2 tabular">{threads.length}</span>}>
            Conversations
          </TabsTrigger>
          <TabsTrigger value="agents" badge={<span className="text-xs font-bold text-mute-2 tabular">{`${joined}/${instances.length}`}</span>}>
            Agents
          </TabsTrigger>
          <TabsTrigger value="graph">Graph</TabsTrigger>
        </TabsList>
        <TabsContent value="threads" className="flex min-h-0 flex-1 flex-col">
          {!view ? (
            <div className="grid flex-1 place-items-center">
              <Spinner size={18} label="Loading the agent mesh" />
            </div>
          ) : threads.length === 0 ? (
            <p className="mx-auto max-w-lg p-6 text-center text-sm text-mute">
              No messages between instances yet. An agent writes to another with <code className="text-[12px]">agent://&lt;pid&gt;</code>; omp's <code className="text-[12px]">agent://peers</code> lists the live ones.
            </p>
          ) : mobile ? (
            current ? (
              <Conversation hostId={hostId} thread={current} view={view} names={names} mobile onBack={() => setPicked(null)} />
            ) : (
              <ThreadList hostId={hostId} threads={threads} names={names} current={undefined} onPick={setPicked} />
            )
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(240px,320px)_minmax(0,1fr)] border-t border-line">
              <div className="flex min-h-0 flex-col border-r border-line">
                <ThreadList hostId={hostId} threads={threads} names={names} current={current?.key} onPick={setPicked} />
              </div>
              {current && <Conversation hostId={hostId} thread={current} view={view} names={names} mobile={false} />}
            </div>
          )}
        </TabsContent>
        <TabsContent value="agents" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <Instances view={view} names={names} mobile={mobile} />
        </TabsContent>
        <TabsContent value="graph" className="flex min-h-0 flex-1 flex-col">
          {view && view.messages.length > 0 ? (
            <Graph view={view} names={names} mobile={mobile} onThread={showThread} />
          ) : (
            <p className="mx-auto max-w-lg p-6 text-center text-sm text-mute">The graph shows who wrote to whom once agents of different instances talk.</p>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** The conversations, the newest first: both instances, the newest message, unread. */
function ThreadList({ hostId, threads, names, current, onPick }: { hostId: string; threads: readonly MeshThread[]; names: Names; current?: string; onPick: (key: string) => void }) {
  const marks = useMeshSeen((s) => s.marks);
  const now = useNow(30_000);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2" role="list" aria-label="Conversations">
      {threads.map((t) => {
        const last = t.messages[t.messages.length - 1] as MeshMessage;
        const unread = threadUnread(t, marks[`${hostId}\n${t.key}`] ?? 0);
        const a = names.instance(t.a);
        const b = names.instance(t.b);
        return (
          <button
            key={t.key}
            type="button"
            role="listitem"
            onClick={() => onPick(t.key)}
            aria-current={t.key === current ? "true" : undefined}
            className={cn("focus-ring flex w-full min-w-0 items-start gap-2.5 rounded-[12px] px-2 py-2 text-left", t.key === current ? "bg-ink/7" : "hover:bg-ink/[0.04]")}
          >
            <span className="relative mt-0.5 shrink-0">
              <AgentGlyph name={a} size={28} />
              <AgentGlyph name={b} size={18} className="absolute -right-1.5 -bottom-1.5 ring-2 ring-tile-1" />
            </span>
            <span className="min-w-0 flex-1 pl-1">
              <span className="flex min-w-0 items-baseline gap-1 text-[12px]">
                <b className={cn("min-w-0 truncate font-extrabold", unread ? "text-ink" : "text-ink-2")}>
                  {a} <span className="font-semibold text-mute-2">↔</span> {b}
                </b>
                <span className="ml-auto shrink-0 pl-1 text-[10.5px] font-semibold text-mute-2 tabular">{formatAge(now - t.last)}</span>
              </span>
              <span className={cn("block truncate text-[11.5px]", unread ? "font-semibold text-ink-2" : "text-mute")}>
                {endName(last.from, names.instance)}: {previewText(last.text) || "(empty)"}
              </span>
              <span className="text-[10.5px] text-mute-2 tabular">
                {t.messages.length} message{t.messages.length === 1 ? "" : "s"}
              </span>
            </span>
            {unread > 0 && <CountBadge count={unread} className="mt-1 shrink-0" />}
          </button>
        );
      })}
    </div>
  );
}

/** A name that opens its TeleFlock agent's session (an instance outside herdr has none). */
function EndName({ name, agentKey }: { name: string; agentKey?: string }) {
  if (!agentKey) {
    return (
      <Tooltip content="Not a TeleFlock agent: omp runs it outside herdr">
        <b className="font-extrabold text-ink">{name}</b>
      </Tooltip>
    );
  }
  return (
    <button type="button" onClick={() => openAgent(agentKey)} className="focus-ring rounded-[4px] font-extrabold text-ink underline-offset-2 hover:underline" title={`Open ${name}`}>
      {name}
    </button>
  );
}

/** What became of a message: sending, queued (and what it waits for), delivered, refused or not delivered. */
function DeliveryLine({ m, recipient }: { m: MeshMessage; recipient: string }) {
  const d = meshDelivery(m.receipt, recipient);
  const line = (
    <span className={cn("flex min-w-0 items-center gap-1 text-[10.5px] font-semibold", d.tone === "failed" ? "text-error" : d.tone === "done" ? "text-done" : "text-accent-hi")}>
      {d.tone === "sending" ? <Spinner size={9} label="sending" /> : d.tone === "queued" ? <Hourglass className="size-3 shrink-0" /> : d.tone === "failed" ? <CircleX className="size-3 shrink-0" /> : <span aria-hidden>✓</span>}
      <span className="min-w-0 truncate">{d.label}</span>
    </span>
  );
  return d.tip ? <Tooltip content={<span className="block max-w-80 whitespace-pre-line">{d.tip}</span>}>{line}</Tooltip> : line;
}

/** A conversation between two instances, oldest first; it counts as read while shown. */
function Conversation({ hostId, thread, view, names, mobile, onBack }: { hostId: string; thread: MeshThread; view: AgentMeshView; names: Names; mobile: boolean; onBack?: () => void }) {
  const now = useNow(30_000);
  const visible = useWindowVisible();
  const byId = useMemo(() => new Map(view.messages.map((m) => [m.id, m])), [view]);
  useEffect(() => {
    if (visible) useMeshSeen.getState().markSeen(hostId, thread.key, thread.last);
  }, [hostId, visible, thread.key, thread.last]);
  const ends = [thread.a, thread.b];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn("flex shrink-0 flex-wrap items-center gap-2 border-b border-line py-2", mobile ? "px-2" : "px-4")}>
        {onBack && (
          <Button size="sm" variant="ghost" icon={<ArrowLeft />} className="h-7 px-2" onClick={onBack}>
            All
          </Button>
        )}
        {ends.map((key, i) => {
          const agentKey = names.agentKey(key);
          return (
            <span key={key} className="flex min-w-0 items-center gap-1.5 text-[12.5px]">
              {i > 0 && <span className="text-mute-2">↔</span>}
              <AgentGlyph name={names.instance(key)} size={20} />
              <EndName name={names.instance(key)} agentKey={agentKey} />
              {agentKey && (
                <Tooltip content={`Open ${names.instance(key)}`}>
                  <button type="button" onClick={() => openAgent(agentKey)} className="focus-ring grid size-5 place-items-center rounded-[6px] text-mute hover:bg-ink/6 hover:text-ink" aria-label={`Open ${names.instance(key)}`}>
                    <ExternalLink className="size-3" />
                  </button>
                </Tooltip>
              )}
            </span>
          );
        })}
      </div>
      <div className={cn("flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-3", mobile ? "px-2" : "px-4")} role="log" aria-label="Messages">
        {thread.messages.map((m) => {
          const reply = m.replyTo ? byId.get(m.replyTo) : undefined;
          const from = glyphOf(m.from, names);
          const recipient = endName(m.to, names.instance);
          return (
            <div key={m.id} className="flex gap-2.5 max-md:gap-1.5">
              <AgentGlyph name={from} size={28} className="mt-0.5" />
              <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11.5px] font-semibold text-mute">
                  <EndName name={endName(m.from, names.instance)} agentKey={names.agentKey(m.from.instance)} />
                  <span className="text-mute-2" aria-label="to">
                    →
                  </span>
                  <EndName name={recipient} agentKey={names.agentKey(m.to.instance)} />
                  {m.wakeRelay && <span className="rounded-full bg-ink/6 px-1.5 py-px text-[10px] font-bold text-ink-2 uppercase">auto-reply</span>}
                  <span className="text-mute-2 tabular" title={new Date(m.at).toLocaleString()}>
                    · {formatAge(now - m.at)}
                  </span>
                </div>
                {reply && (
                  <span className="flex max-w-full min-w-0 items-center gap-1 text-[11px] text-mute">
                    <Reply className="size-3 shrink-0" />
                    <span className="min-w-0 truncate">
                      {endName(reply.from, names.instance)}: {previewText(reply.text)}
                    </span>
                  </span>
                )}
                <div className={cn("max-w-[min(680px,92%)] rounded-[16px] rounded-tl-[5px] px-3 py-1.5", m.progress && "italic")} style={tint(from)}>
                  {m.text.trim() ? <Markdown text={m.text} className="text-[13px] text-ink" /> : <span className="text-xs text-mute-2 italic">(empty)</span>}
                </div>
                <DeliveryLine m={m} recipient={recipient} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The host's omp instances: each one's place in the mesh and, when out of it, why. */
function Instances({ view, names, mobile }: { view?: AgentMeshView; names: Names; mobile: boolean }) {
  if (!view) return null;
  const rank = (state: string) => (state === "joined" ? 0 : state === "unknown" ? 2 : 1);
  const list = [...view.instances].sort((a, b) => rank(a.mesh) - rank(b.mesh) || names.instance(a.key).localeCompare(names.instance(b.key)));
  return (
    <div className={cn("flex flex-col gap-1 py-2", mobile ? "px-2" : "px-4")} role="list">
      {list.map((i) => {
        const name = names.instance(i.key);
        const agentKey = names.agentKey(i.key);
        const s = meshStateText(i);
        return (
          <div key={i.key} role="listitem" className="flex min-w-0 items-start gap-2.5 rounded-[12px] px-2 py-2 hover:bg-ink/[0.03]">
            <AgentGlyph name={name} size={28} className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12.5px]">
                <EndName name={name} agentKey={agentKey} />
                <span className={cn("rounded-full px-1.5 py-px text-[10px] font-bold", i.mesh === "joined" ? "bg-done/15 text-done" : i.mesh === "unknown" ? "bg-ink/6 text-mute" : "bg-sun-2/15 text-sun-2")}>{s.label}</span>
                {!agentKey && <span className="text-[10.5px] font-semibold text-mute-2">not in TeleFlock</span>}
              </div>
              <div className="truncate text-[11px] text-mute">{[i.title && i.title !== name ? i.title : undefined, i.cwd, i.pid ? `pid ${i.pid}` : undefined].filter(Boolean).join(" · ")}</div>
              {s.why && <div className="text-[11px] text-mute-2">{s.why}</div>}
            </div>
            {agentKey && (
              <Button size="sm" variant="ghost" icon={<ExternalLink />} className="h-7 shrink-0 px-2" onClick={() => openAgent(agentKey)}>
                Open
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A box's glyph, gaps, padding and border around its name; its height; the longest name it shows before cutting it. */
const BOX_PAD = 58;
const BOX_H = 46;
/** Of BOX_H, the two lines of text (17 + 15 px), which Android's text zoom grows. */
const BOX_TEXT_H = 32;
const NAME_MAX = 168;

/**
 * Who wrote to whom: each instance a box (what it sent and got), an arrow per direction with its
 * count (thicker with more messages, dashed when none got through); an arrow opens its
 * conversation. The canvas's own size decides the drawing (`meshLayout`): a ring when it is wide, a
 * column on a phone, the names at full size either way. Pointing at an instance, or tapping it,
 * lights its arrows.
 */
function Graph({ view, names, mobile, onThread }: { view: AgentMeshView; names: Names; mobile: boolean; onThread: (key: string) => void }) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const size = useBoxSize(canvasRef);
  const font = useFontFamily(canvasRef);
  // Android's text zoom grows the boxes' text, not the canvas's.
  const zoom = useTextZoom();
  const [pinned, setPinned] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const { nodes, edges } = useMemo(() => meshGraph(view), [view]);
  const labels = useMemo(() => new Map(nodes.map((n) => [n.key, { name: names.instance(n.key), counts: `${n.sent} sent · ${n.got} got` }])), [nodes, names]);
  // `font` changes once the web fonts loaded: the names are measured again.
  const layout = useMemo(() => {
    if (size.w <= 0) return undefined;
    const family = font?.family ?? "sans-serif";
    const boxes = nodes.map((n) => {
      const l = labels.get(n.key);
      // The app's digits are tabular: as wide as a 0, which the canvas's proportional ones are not.
      const text = l ? Math.max(textWidth(l.name, `800 13px ${family}`), textWidth(l.counts.replace(/\d/g, "0"), `600 11.5px ${family}`)) * zoom : 0;
      return { key: n.key, w: Math.ceil(Math.min(NAME_MAX, text)) + BOX_PAD, h: BOX_H - BOX_TEXT_H + Math.ceil(BOX_TEXT_H * zoom) };
    });
    return meshLayout(boxes, edges, size.w, size.h);
  }, [nodes, edges, labels, font, zoom, size.w, size.h]);
  const hot = pinned ?? hover;
  const lit = (e: MeshEdge) => e.from === hot || e.to === hot;
  // The lit arrows over the others.
  const arrows = layout ? [...layout.arrows].sort((a, b) => Number(lit(a.edge)) - Number(lit(b.edge))) : [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={canvasRef} className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]" onClick={() => setPinned(null)}>
        {layout && (
          <div className="relative" style={{ width: layout.width, height: layout.height }}>
            <svg width={layout.width} height={layout.height} className="pointer-events-none absolute inset-0" role="group" aria-label="Who wrote to whom">
              {arrows.map((a) => {
                const e = a.edge;
                const dead = e.failed === e.count;
                const on = lit(e);
                const label = `${labels.get(e.from)?.name ?? e.from} → ${labels.get(e.to)?.name ?? e.to}: ${e.count} message${e.count === 1 ? "" : "s"}${e.failed ? `, ${e.failed} not delivered` : ""}`;
                return (
                  // biome-ignore lint/a11y/useSemanticElements: an SVG arrow
                  <g
                    key={`${e.from}\n${e.to}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`${label}. Open the conversation`}
                    className={cn("cursor-pointer outline-none transition-opacity hover:text-ink focus-visible:text-ink", on ? "text-accent-hi" : dead ? "text-error/75" : "text-mute", hot !== null && !on && "opacity-20")}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onThread(threadKey(e.from, e.to));
                    }}
                    onKeyDown={(ev) => {
                      if (ev.key !== "Enter" && ev.key !== " ") return;
                      ev.preventDefault();
                      onThread(threadKey(e.from, e.to));
                    }}
                  >
                    <title>{label}</title>
                    <path d={a.d} fill="none" stroke="transparent" strokeWidth={mobile ? 24 : 16} className="[pointer-events:stroke]" />
                    <path d={a.d} fill="none" stroke="currentColor" strokeWidth={a.width} strokeLinecap="round" strokeDasharray={dead ? "5 4" : undefined} />
                    <path d={a.head} fill="currentColor" />
                    <g className="pointer-events-auto">
                      <rect x={a.badge.x - a.badge.w / 2} y={a.badge.y - a.badge.h / 2} width={a.badge.w} height={a.badge.h} rx={a.badge.h / 2} className="fill-tile-2" stroke="currentColor" strokeOpacity={0.6} />
                      <text x={a.badge.x} y={a.badge.y} textAnchor="middle" dominantBaseline="central" className={cn("text-[11.5px] font-extrabold tabular", e.failed ? "fill-error" : "fill-ink")}>
                        {e.count}
                      </text>
                    </g>
                  </g>
                );
              })}
            </svg>
            {nodes.map((n) => {
              const p = layout.boxes.get(n.key);
              const l = labels.get(n.key);
              if (!p || !l) return null;
              const pin = pinned === n.key;
              const near = hot === null || hot === n.key || edges.some((e) => (e.from === hot && e.to === n.key) || (e.to === hot && e.from === n.key));
              return (
                <button
                  key={n.key}
                  type="button"
                  aria-pressed={pin}
                  aria-label={`${l.name}: ${l.counts}`}
                  title={l.name}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setPinned(pin ? null : n.key);
                  }}
                  onPointerEnter={(ev) => {
                    if (ev.pointerType === "mouse") setHover(n.key);
                  }}
                  onPointerLeave={() => setHover(null)}
                  className={cn(
                    "focus-ring absolute flex items-center gap-2 rounded-[14px] border py-1 pr-2.5 pl-2 text-left shadow-d1 transition-[opacity,box-shadow]",
                    !near && "opacity-35",
                    pin && "shadow-[0_0_0_2px_var(--color-accent),var(--shadow-d1)]",
                  )}
                  style={{
                    left: p.x - p.w / 2,
                    top: p.y - p.h / 2,
                    width: p.w,
                    height: p.h,
                    backgroundImage: tint(l.name).backgroundImage,
                    borderColor: `color-mix(in oklab, ${agentGlyphTheme(l.name).from} 34%, transparent)`,
                  }}
                >
                  <AgentGlyph name={l.name} size={28} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-[13px] leading-[17px] font-extrabold text-ink">{l.name}</span>
                    <span className="truncate text-[11.5px] leading-[15px] font-semibold text-mute tabular">{l.counts}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <GraphLegend mobile={mobile} />
    </div>
  );
}

/** What the graph's marks mean, for someone who never saw omp's mesh. */
function GraphLegend({ mobile }: { mobile: boolean }) {
  // An arrow with a count: all delivered, some not (the count in red), none (dashed, red).
  const mark = (delivered: "all" | "some" | "none") => (
    <svg width="46" height="18" viewBox="0 0 46 18" aria-hidden className={cn("shrink-0", delivered === "none" ? "text-error/75" : "text-mute")}>
      <path d="M1 9H36" stroke="currentColor" strokeWidth={2} strokeDasharray={delivered === "none" ? "4 3" : undefined} />
      <path d="M35 4.5L44 9L35 13.5Z" fill="currentColor" />
      {delivered !== "none" && (
        <>
          <rect x="10.5" y="2.5" width="15" height="13" rx="6.5" className="fill-tile-2" stroke="currentColor" strokeOpacity={0.6} />
          <text x="18" y="9" textAnchor="middle" dominantBaseline="central" className={cn("text-[9.5px] font-extrabold", delivered === "some" ? "fill-error" : "fill-ink")}>
            2
          </text>
        </>
      )}
    </svg>
  );
  return (
    <div className={cn("flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-line py-2 text-[11.5px] font-semibold text-mute", mobile ? "px-3" : "px-4")}>
      <span className="flex items-center gap-1.5">{mark("all")} wrote to: 2 messages</span>
      <span className="flex items-center gap-1.5">{mark("some")} not all delivered</span>
      <span className="flex items-center gap-1.5">{mark("none")} none delivered</span>
      <span>{mobile ? "Tap" : "Click"} an arrow to read the conversation</span>
    </div>
  );
}
