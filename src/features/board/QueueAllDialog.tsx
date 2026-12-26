import { Check, CornerDownRight, ListPlus } from "lucide-react";
import { useId, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { core, draftKey, drafts, parseAgentKey, toApiError, useAgent, useCore, useDraft, useHosts } from "@/core";
import { isChat } from "@/core/chats";
import type { Delivery } from "@/core/gen";
import { Button, cn, EmptyState, Kbd, Spinner, Textarea, toast, toastWhile, Tooltip, useIsMobile } from "@/design";
import { isMac } from "@/design/lib/platform";
import { useMultiHost } from "@/features/hosts/HostBadge";
import { haptic } from "@/features/shell/haptics";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { HostTag } from "./AgentCard";
import { useBoard } from "./boardStore";
import { answeredBy, type QueueScope, type QueueSend, type QueueSends, queueBlock, queueSummary, runningKeys, sendingTo, settleSend, stillOut } from "./queueAll";
import { RepoTag } from "./RepoTag";

const DRAFT_KEY = draftKey("board.queueAll");
const NONE: string[] = [];
const MOD = isMac ? "⌘" : "Ctrl";

/** Whether the dialog is open; `gen` gives every open a fresh body (rows and picks start over). `sends`: how each agent's send went. */
const useQueueAllDialog = create<{ open: boolean; gen: number; sends: QueueSends }>(() => ({ open: false, gen: 0, sends: {} }));

/** Settles once every send so far is answered. Never rejects. */
let allAnswered: Promise<unknown> = Promise.resolve();

/** "Queue a message for all running agents": Running lane header, phone Running section, palette. */
export function openQueueAll(): void {
  useQueueAllDialog.setState((s) => ({ open: true, gen: s.gen + 1, sends: stillOut(s.sends) }));
}

/** Sends still out go on without the dialog: a toast says so until the last one is answered, or the dialog shows them again. */
function closeQueueAll(): void {
  useQueueAllDialog.setState({ open: false });
  const out = Object.keys(stillOut(useQueueAllDialog.getState().sends)).length;
  if (out === 0) return;
  const reopened = new Promise<void>((resolve) => {
    const stop = useQueueAllDialog.subscribe((s) => {
      if (!s.open) return;
      stop();
      resolve();
    });
  });
  void toastWhile(`Sending to ${out === 1 ? "1 agent" : `${out} agents`}…`, Promise.race([allAnswered, reopened]));
}

/** A send's id: random, from what every context has (`randomUUID` needs a secure one). */
function newSendId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The board's filters, which pick the recipients (the host filter is the title-bar pill). */
function useScope(): QueueScope {
  const hostId = useHosts((s) => s.filter);
  const repo = useBoard((s) => s.repo);
  return { hostId, repo };
}

/**
 * Lane-header button (desktop Running lane, phone Running section): shown while at least `min`
 * agents run in the board's filter and one of them can take a message.
 */
export function QueueAllButton({ min = 2, mobile = false }: { min?: number; mobile?: boolean }) {
  const scope = useScope();
  const ready = useCore((s) => {
    const keys = runningKeys(s, scope);
    return keys.length >= min && keys.some((k) => queueBlock(s, k) === null);
  });
  if (!ready) return null;
  return (
    <Tooltip content="Queue a message for all running agents">
      <button
        type="button"
        onClick={() => {
          if (mobile) haptic("select");
          openQueueAll();
        }}
        className={cn(
          "flex shrink-0 items-center gap-1 rounded-full font-bold text-mute focus-ring hover:bg-ink/6 hover:text-ink",
          mobile ? "relative touch-hit-tight px-2.5 py-1 text-xs pressable [&_svg]:size-3.5" : "-my-0.5 px-2 py-0.5 text-2xs [&_svg]:size-3",
        )}
      >
        <ListPlus aria-hidden />
        Queue for all
      </button>
    </Tooltip>
  );
}

/** Mounted once by the shell (`app/App.tsx`). */
export function QueueAllDialog() {
  const open = useQueueAllDialog((s) => s.open);
  const gen = useQueueAllDialog((s) => s.gen);
  // the body stays while the dialog animates out
  if (gen === 0) return null;
  return <QueueAllBody key={gen} gen={gen} open={open} />;
}

/** One agent, through its own host; its row tells the outcome. Never rejects. Resolves to why it failed. */
async function promptOne(key: string, send: QueueSend): Promise<string | undefined> {
  const { hostId, agentId } = parseAgentKey(key);
  const failed = await core
    .host(hostId)
    .call("agent.prompt", { agentId, text: send.text, images: [], delivery: send.delivery, sendId: send.id })
    .then(() => undefined, toApiError);
  const sends = answeredBy(useQueueAllDialog.getState().sends, key, send.id, failed);
  useQueueAllDialog.setState({ sends });
  return failed && [failed.message, failed.hint].filter(Boolean).join(" — ");
}

function QueueAllBody({ gen, open }: { gen: number; open: boolean }) {
  const mobile = useIsMobile();
  const multiHost = useMultiHost();
  const scope = useScope();
  const filterName = useHosts((s) => (s.filter === "all" ? null : (s.profiles.find((p) => p.id === s.filter)?.name ?? s.filter)));
  const [text, setText, clearText] = useDraft(DRAFT_KEY);
  const running = useCore(useShallow((s) => (open ? runningKeys(s, scope) : NONE)));
  // Rows stay put while the dialog is open, so none moves under the pointer: an agent whose turn
  // ends keeps its row (it gets the message at once), agents that start running join at the end.
  const [keys, setKeys] = useState(running);
  const joined = running.filter((k) => !keys.includes(k));
  if (joined.length > 0) setKeys([...keys, ...joined]);
  const rows = useCore(useShallow((s) => keys.filter((k) => s.agents[k] !== undefined)));
  const blocks = useCore(useShallow((s) => rows.map((k) => queueBlock(s, k))));
  const names = useCore(useShallow((s) => rows.map((k) => s.agents[k]?.name ?? parseAgentKey(k).agentId)));
  /** Picks are everything that can take it, less what was unticked: an agent that becomes able to joins ticked. */
  const [unpicked, setUnpicked] = useState<ReadonlySet<string>>(() => new Set());
  const sends = useQueueAllDialog((s) => s.sends);

  // One still being sent to waits for its answer; the others can get this message or another meanwhile.
  const able = rows.filter((k, i) => blocks[i] === null && sends[k]?.state !== "sending");
  const picked = able.filter((k) => !unpicked.has(k));
  const message = text.trim();
  const canSend = message !== "" && picked.length > 0;
  const scopeText = [filterName, scope.repo].filter(Boolean).join(" · ");

  const send = async (delivery: Delivery) => {
    if (!canSend) return;
    const out = sendingTo(useQueueAllDialog.getState().sends, picked, message, delivery, newSendId);
    useQueueAllDialog.setState({ sends: out });
    /** What the dialog does with an answer, as it is by then: a slow send must not close one opened again meanwhile, nor clear a draft edited since. */
    const settle = () => {
      const now = useQueueAllDialog.getState();
      return settleSend({ gen, draft: text }, { gen: now.gen, draft: drafts.get(DRAFT_KEY), sends: now.sends });
    };
    // every agent at once, each through its own host
    const answers = Promise.all(
      picked.map(async (key) => {
        const error = await promptOne(key, out[key] as QueueSend);
        // a retry of the same text goes to the ones that failed (still ticked, with why)
        if (error === undefined && settle() !== "leave") setUnpicked((s) => new Set([...s, key]));
        return { key, name: names[rows.indexOf(key)] ?? key, error };
      }),
    );
    allAnswered = Promise.allSettled([allAnswered, answers]).then(() => undefined);
    const results = await answers;
    const { title, failed } = queueSummary(results, delivery);
    toast({
      title,
      description:
        failed.length > 0 ? (
          <ul className="flex flex-col gap-0.5">
            {failed.slice(0, 4).map((f) => (
              <li key={f.key}>
                <b className="font-bold text-ink">{f.name}</b>: {f.error}
              </li>
            ))}
            {failed.length > 4 && <li>and {failed.length - 4} more</li>}
          </ul>
        ) : delivery === "followUp" ? (
          "Each one gets it when its current turn ends."
        ) : (
          "It reaches each one now, during its turn."
        ),
      status: failed.length > 0 ? "error" : "done",
      duration: failed.length > 0 ? 10_000 : 3200,
    });
    haptic(failed.length > 0 ? "warning" : "success");
    if (settle() !== "close") return;
    clearText();
    closeQueueAll();
  };

  const toggle = (key: string, on: boolean) => {
    const next = new Set(unpicked);
    if (on) next.delete(key);
    else next.add(key);
    setUnpicked(next);
  };
  const allPicked = able.length > 0 && picked.length === able.length;

  const footer = (
    <div className="flex w-full items-center gap-2">
      {!mobile && (
        <span className="mr-auto flex items-center gap-1 text-2xs font-semibold text-mute-2">
          <Kbd>{MOD}</Kbd>
          <Kbd>↵</Kbd> queue
        </span>
      )}
      <Tooltip content="Steer now: it reaches each agent during its current turn">
        <Button icon={<CornerDownRight />} disabled={!canSend} onClick={() => void send("auto")} className={mobile ? "flex-1" : undefined}>
          Steer now
        </Button>
      </Tooltip>
      <Button variant="primary" icon={<ListPlus />} disabled={!canSend} onClick={() => void send("followUp")} className={mobile ? "flex-1" : undefined}>
        {picked.length > 0 ? `Queue for ${picked.length}` : "Queue"}
      </Button>
    </div>
  );

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(o) => !o && closeQueueAll()}
      title="Queue a message for running agents"
      description="It waits in each agent's queue until its current turn ends, then goes in as its next prompt."
      icon={<ListPlus />}
      width={600}
      footer={footer}
    >
      <div
        className="flex min-w-0 flex-col gap-4 pb-1"
        onKeyDownCapture={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            void send("followUp");
          }
        }}
      >
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. When you're done, run the full test suite and sum up what changed"
          aria-label="Message"
          autoFocus={!mobile}
          rows={3}
          maxHeight={mobile ? 160 : 220}
        />
        <section aria-label="Recipients" className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 items-center gap-2.5 px-1">
            <input
              type="checkbox"
              aria-label="Pick every agent that can take it"
              className="size-4 shrink-0 accent-accent"
              checked={allPicked}
              ref={(el) => {
                if (el) el.indeterminate = picked.length > 0 && !allPicked;
              }}
              disabled={able.length === 0}
              onChange={() => setUnpicked(allPicked ? new Set(able) : new Set())}
            />
            <h3 className="text-sm font-bold text-ink">To</h3>
            <span className="text-2xs text-mute-2 tabular">
              {picked.length} of {rows.length} picked
            </span>
            {scopeText && (
              <span className="ml-auto min-w-0 truncate text-2xs font-semibold text-mute-2" title="The board's filters pick who gets it">
                Board filter: {scopeText}
              </span>
            )}
          </div>
          {rows.length === 0 ? (
            <EmptyState compact title="Nothing running" description={scopeText ? `No agent is working in the board's filter (${scopeText}).` : "No agent is working right now."} className="my-2" />
          ) : (
            <ul className="flex flex-col gap-1.5">
              {rows.map((k, i) => (
                <RecipientRow
                  key={k}
                  agentKey={k}
                  blocked={blocks[i] ?? null}
                  picked={picked.includes(k)}
                  multiHost={multiHost}
                  send={sends[k]}
                  onToggle={(on) => toggle(k, on)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>
    </ResponsiveDialog>
  );
}

function RecipientRow({
  agentKey,
  blocked,
  picked,
  multiHost,
  send,
  onToggle,
}: {
  agentKey: string;
  /** Why it can't take the message (listed, unticked); null when it can. */
  blocked: string | null;
  picked: boolean;
  multiHost: boolean;
  /** How the last send to it goes, or went. */
  send?: QueueSend;
  onToggle(on: boolean): void;
}) {
  const id = useId();
  const agent = useAgent(agentKey);
  if (!agent) return null;
  const queued = agent.omp?.queue.followUp.length ?? 0;
  // its turn ended while the dialog was open: a queued message starts it at once
  const idle = blocked === null && agent.column !== "running";
  const line = blocked ?? (idle ? "Its turn ended: it starts on this right away" : agent.title);
  const steer = send?.delivery === "auto";
  return (
    <li className={cn("rounded-lg px-3 py-2 transition-colors", picked ? "bg-accent/10 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_40%,transparent)]" : "bg-ink/[0.03] shadow-hairline")}>
      <div className="flex items-start gap-3">
        {send?.state === "sending" ? (
          <Spinner size={16} label={steer ? "Sending" : "Queueing"} className="mt-0.5" />
        ) : (
          <input id={id} type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={picked} disabled={blocked !== null} onChange={(e) => onToggle(e.target.checked)} />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <label htmlFor={id} className={cn("min-w-[4ch] shrink truncate text-sm font-bold", blocked === null ? "cursor-pointer text-ink" : "text-ink-2")}>
              {agent.name}
            </label>
            {multiHost && <HostTag hostId={agent.hostId} />}
            <RepoTag hostId={agent.hostId} repo={agent.repo} branch={agent.branch} cwd={agent.cwd} chat={isChat(agent)} />
            {send?.state === "sending" ? (
              <span className="ml-auto shrink-0 text-2xs font-bold text-ink-2">{steer ? "Sending…" : "Queueing…"}</span>
            ) : send?.state === "sent" ? (
              <span data-status="done" className="ml-auto flex shrink-0 items-center gap-0.5 text-2xs font-bold st-text">
                <Check className="size-3" aria-hidden />
                {steer ? "Sent" : "Queued"}
              </span>
            ) : (
              queued > 0 && <span className="ml-auto shrink-0 text-2xs font-semibold text-mute-2 tabular">{queued} queued</span>
            )}
          </div>
          {line && <p className={cn("mt-0.5 truncate text-xs", blocked !== null ? "text-mute-2" : "text-mute")} title={line}>{line}</p>}
          {send?.state === "failed" && (
            <p className="mt-1 text-xs text-error-ink">
              <span className="font-bold">
                {send.unsure ? "Maybe not" : "Not"} {steer ? "sent" : "queued"}:{" "}
              </span>
              {send.error}
            </p>
          )}
        </div>
      </div>
    </li>
  );
}
