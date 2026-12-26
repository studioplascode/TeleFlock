import { ChevronRight, CircleAlert, CircleCheck, ExternalLink, FlaskConical, Hourglass, KeyRound, RefreshCw, RotateCw, Unplug } from "lucide-react";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { type SessionEntry, useAgent, useCore } from "@/core";
import type { McpFailure, McpFailureKind, ToolItem } from "@/core/gen";
import { Button, cn } from "@/design";
import { SessionCtx, type SessionRef } from "@/features/session/context";
import { idleForRestart } from "@/features/session/composer/fresh";
import { useOpenOnFind } from "@/features/session/find/reveal";
import { confirmAction } from "@/features/workspace/shared/overlays";
import {
  covers,
  failureLine,
  type FixAction,
  fixActions,
  FIXED_WORDS,
  type FixGroup,
  type FixIndex,
  fixIndex,
  reloadKeepsCache,
  retryMessage,
  retryOffer,
  serverFacts,
  signInElsewhere,
  TIMEOUT_HINT,
  workedLater,
} from "./fix";
import { ensureList, fixKey, type FixTarget, heldRetry, listKey, openServer, reloadSession, signIn, tellRetry, testServer, useApplyToolsNow, useMcpFixes } from "./fixStore";
import { plural } from "./model";
import { TestOutcome } from "./parts";
import { SignInPanel } from "./SignIn";

/*
 * A failed MCP call's card body (architecture §3.15 "Failed calls"): one line saying which server
 * failed and how (`github MCP · signed out`), the fixes that apply to it (Sign in, Test, Reload MCP
 * in this session, Open server) or what fixed it and "Tell the agent to retry", and omp's raw error
 * under a fold. Several failed calls of one server in one turn carry their fixes once, on the newest.
 * Its height is what `session/transcript/estimate.ts` (`mcpBodyHeight`) sizes the row by before it
 * renders: the fixes show from the first frame (disabled until the folder's list says which apply).
 */

const KIND_ICON: Record<McpFailureKind, typeof KeyRound> = { signedOut: KeyRound, authFailed: KeyRound, unreachable: Unplug, timeout: Hourglass, toolError: CircleAlert };
const KIND_TONE: Record<McpFailureKind, string> = {
  signedOut: "bg-warn/14 text-warn",
  authFailed: "bg-warn/14 text-warn",
  unreachable: "bg-error/14 text-error",
  timeout: "bg-warn/14 text-warn",
  toolError: "bg-error/14 text-error",
};

/** Indexes per transcript version, shared by every card of the session. */
const indexes = new WeakMap<object, FixIndex>();

function indexOf(e: SessionEntry | undefined): FixIndex | undefined {
  if (!e) return undefined;
  let ix = indexes.get(e.items);
  if (!ix) {
    ix = fixIndex(e.itemIds.map((id) => e.items[id]));
    indexes.set(e.items, ix);
  }
  return ix;
}

/** Where a card stands among its session's failures: its group (none outside the session's own transcript), and whether a later call of its server worked. */
interface Place {
  group?: FixGroup;
  later: boolean;
}

const samePlace = (a: Place, b: Place) =>
  a.later === b.later && a.group?.carrier === b.group?.carrier && a.group?.count === b.group?.count && a.group?.latest === b.group?.latest && a.group?.calls.map((c) => c.fn).join() === b.group?.calls.map((c) => c.fn).join();

/** `fold`: `children` are omp's raw error, for the curious; else (an eval call's code and output) they show under the line. */
export function McpFailureBody({ item, failure, fold = true, findRow, findText, children }: { item: ToolItem; failure: McpFailure; fold?: boolean; findRow: string; findText?: string; children: ReactNode }) {
  const session = useContext(SessionCtx);
  const [raw, setRaw] = useState(false);
  // Find's current match in omp's error opens the fold.
  useOpenOnFind(findRow, () => setRaw(true), findText);
  const strip = session ? <FixStrip session={session} item={item} failure={failure} /> : <Line failure={failure} />;
  if (!fold)
    return (
      <div data-mcp-failure={failure.kind}>
        {strip}
        <div className="border-t border-line">{children}</div>
      </div>
    );
  return (
    <div data-mcp-failure={failure.kind}>
      {strip}
      <button
        type="button"
        data-find-skip
        aria-expanded={raw}
        onClick={() => setRaw(!raw)}
        // 32 px tall on touch screens: the card's edge would cut a hit area grown below it
        className="focus-ring flex w-full items-center gap-1 border-t border-line px-3 py-1.5 text-left text-2xs font-semibold text-mute-2 hover:bg-ink/[0.025] hover:text-mute max-md:px-2.5 [@media(hover:none)]:py-2"
      >
        <ChevronRight className={cn("size-3 transition-transform duration-200", raw && "rotate-90")} />
        Raw error
      </button>
      {raw && <div className="border-t border-line">{children}</div>}
    </div>
  );
}

/** The one line: icon by class, `server MCP · how`, and what follows it (a count, a note). */
function Line({ failure, fixed, muted, children }: { failure: McpFailure; fixed?: string; muted?: boolean; children?: ReactNode }) {
  const Icon = fixed ? CircleCheck : KIND_ICON[failure.kind];
  // `failureLine` is `<server> MCP · <how>`: the name in bold, how it failed (or what fixed it) in its tone.
  const name = `${failure.server} MCP`;
  const how = fixed ?? failureLine(failure).slice(name.length + 3);
  return (
    <span data-find-skip className="flex min-w-0 items-center gap-2">
      <span className={cn("grid size-6 shrink-0 place-items-center rounded-[8px] [&_svg]:size-3.5", muted ? "bg-ink/6 text-mute-2" : fixed ? "bg-done/14 text-done" : KIND_TONE[failure.kind])}>
        <Icon />
      </span>
      <span className={cn("min-w-0 text-[12.5px] leading-tight", muted ? "text-mute" : "text-ink")}>
        <span className="font-bold">{name}</span>
        <span className={cn("font-semibold", muted ? "text-mute-2" : fixed ? "text-done" : failure.kind === "unreachable" || failure.kind === "toolError" ? "text-error-ink" : "text-warn")}>
          {" · "}
          {how}
        </span>
        {children}
      </span>
    </span>
  );
}

const Note = ({ children }: { children: ReactNode }) => <span className="text-2xs font-semibold text-mute-2"> · {children}</span>;

/** A moment for a retry that left the session's queue to land as a row before the card takes it as dropped. */
const LAND_MS = 4000;

/** Whether `waiting` turned false less than `LAND_MS` ago; the card renders again once that moment is over. */
function useJustLeft(waiting: boolean): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (waiting) setSeen(true);
    else if (seen) {
      const t = setTimeout(() => setSeen(false), LAND_MS);
      return () => clearTimeout(t);
    }
  }, [waiting, seen]);
  return seen && !waiting;
}

const Hint = ({ children }: { children: ReactNode }) => <p className="pl-8 text-2xs font-semibold text-mute-2">{children}</p>;

function FixStrip({ session, item, failure }: { session: SessionRef; item: ToolItem; failure: McpFailure }) {
  const { hostId, agentId, key } = session;
  const agent = useAgent(key);
  const online = useCore((s) => s.status[hostId]?.phase === "online");
  const promptable = useCore((s) => s.sessions[key]?.meta?.caps?.prompt === true);
  const cwd = agent?.cwd ?? undefined;
  const fixable = failure.kind !== "toolError";
  // The session folder's servers; once its folder is gone from the host (`mcp.list` answers
  // `not_found`: a worktree cleaned up), the host's servers for all projects.
  const folder = useMcpFixes((s) => s.lists[listKey(hostId, cwd)]);
  const gone = folder?.list === undefined && folder?.error?.code === "not_found";
  const listCwd = gone ? undefined : cwd;
  const shown = useMcpFixes((s) => s.lists[listKey(hostId, listCwd)]);
  useEffect(() => {
    if (online && fixable) void ensureList(hostId, listCwd);
  }, [online, fixable, hostId, listCwd]);
  // Every server the list names: `git`'s calls are not `git_hub`'s (`workedLater`).
  const names = shown?.list?.servers.map((s) => s.name);
  const place = useCore((s): Place => {
    const ix = indexOf(s.sessions[key]);
    return { group: ix?.groups.get(item.id), later: ix ? workedLater(ix, failure.server, item.at, names ? [...ix.servers, ...names] : ix.servers) : false };
  }, samePlace);
  const fk = fixKey(key, failure.server);
  const fix = useMcpFixes((s) => s.fixes[fk]);
  const busy = useMcpFixes((s) => s.busy[fk]);
  const test = useMcpFixes((s) => s.tests[fk]);
  const live = agent?.omp?.link === "live";
  // Kept through a read that failed; none at all: the read failed (its error says why) or is on its way.
  const facts = serverFacts(shown?.list, failure.server);
  const listError = shown?.list === undefined && shown?.loading === false ? shown.error : undefined;
  const actions = listError ? [] : fixActions(failure.kind, facts, live && agent?.omp?.bridge === true);
  // While the list is on its way the class's likely fixes show disabled, so the card keeps its height.
  const pending = facts === undefined;
  const applyToolsNow = useApplyToolsNow(hostId, listCwd, actions.includes("reload") && online);
  const keepsCache = reloadKeepsCache(agent?.omp?.version, applyToolsNow);
  const carrier = !place.group || place.group.carrier === item.id;
  const target: FixTarget = { hostId, agentId, sessionKey: key, cwd: listCwd, server: failure.server, scope: facts?.scope };
  const pad = "flex flex-col gap-2 px-3 py-2.5 max-md:px-2.5";
  const fixed = fixable && covers(fix, item.at) ? fix : undefined;
  // A reload that waited for the turn has run once the agent is idle again.
  const how = fixed?.how === "reloadQueued" && agent && idleForRestart(agent) ? "reloaded" : fixed?.how;
  const calls = place.group?.calls ?? [{ tool: failure.tool }];
  // What goes to the agent: on the button, and confirmed first when it names several calls or one that may already have run.
  const retryText = how ? retryMessage(failure.server, calls, how) : "";
  // A retry tf-hostd holds for the waiting reload: this device's (`Fix.held`), or another's in the same words.
  const held = useCore((s) => (fixed ? heldRetry(s.sessions[key], fixed.held ?? retryText, fixed.through) : "none"));
  const justLeft = useJustLeft(held === "waiting");

  if (fixed && how) {
    // The retry as it stands: held for the reload (or it just left the queue, its row on its way), at the agent, or not
    // (any more) asked for: one Stop, Mark done, a cancel, another message or its 15 minutes dropped is offered again.
    const retry = held === "waiting" || justLeft ? "waiting" : held === "sent" || (fixed.retried && fixed.held === undefined) ? "asked" : undefined;
    const offer = carrier ? retryOffer({ ...fixed, how, retried: retry !== undefined }, failure.kind, place.group, { agent, later: place.later, promptable: live && promptable }) : null;
    const tested = fixed.how === "connected" && test?.result?.status === "connected" ? test.result : undefined;
    const unsure = calls.some((c) => c.unsure);
    const askRetry = async () => {
      if (calls.length > 1 || unsure) {
        const body = (
          <div className="flex flex-col gap-2">
            <p className="rounded-md bg-ink/[0.04] px-3 py-2 break-words text-ink-2 shadow-hairline">{retryText}</p>
            {unsure && <p className="text-xs text-mute">A call that timed out, or lost its connection after it was sent, may have done its work already: the agent checks before it calls again.</p>}
          </div>
        );
        if (!(await confirmAction({ title: calls.length > 1 ? `Ask the agent to retry ${calls.length} calls?` : "Ask the agent to retry?", body, confirmLabel: "Send" }))) return;
      }
      await tellRetry(target, retryText, offer?.way === "afterReload");
    };
    const send = offer && (offer.way === "prompt" || offer.way === "afterReload" || offer.way === "restart") && (
      <Button
        size="sm"
        variant="primary"
        icon={<RotateCw />}
        loading={busy === "retry"}
        className="ml-auto max-md:ml-8"
        title={
          offer.way === "restart"
            ? `Restarts it onto ${offer.onto} first (omp ${offer.omp} reads a new sign-in only when it starts), then: ${retryText}`
            : offer.way === "afterReload"
              ? `Sent once the reload ran: ${retryText}`
              : retryText
        }
        onClick={() => void askRetry()}
      >
        {offer.way === "restart" ? "Restart and retry" : "Tell the agent to retry"}
      </Button>
    );
    return (
      <div className={pad}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Line failure={failure} fixed={FIXED_WORDS[how]}>
            {tested && <Note>{`${(tested.ms / 1000).toFixed(1)} s · ${plural(tested.tools.length, "tool")}`}</Note>}
            {retry && <Note>{retry === "waiting" ? "retries after the reload" : "asked the agent to retry"}</Note>}
          </Line>
          {send}
        </div>
        {offer?.way === "restartLater" && <Hint>{`omp ${offer.omp} reads a new sign-in only when it starts: once this turn ends, restart it onto ${offer.onto} and retry.`}</Hint>}
        {offer?.way === "byHand" && <Hint>{`omp ${offer.omp} reads a new sign-in only when it starts: exit it and resume its session, then ask it to retry.`}</Hint>}
      </div>
    );
  }
  if (!fixable)
    return (
      <div className={pad}>
        <Line failure={failure} />
        {failure.message && <p className="line-clamp-3 pl-8 text-xs break-words text-mute">{failure.message}</p>}
      </div>
    );
  if (place.later)
    return (
      <div className={pad}>
        <Line failure={failure} muted>
          <Note>a later call worked</Note>
        </Line>
      </div>
    );
  if (!carrier)
    return (
      <div className={pad}>
        <Line failure={failure}>
          <Note>fix below</Note>
        </Line>
      </div>
    );

  const elsewhere = signInElsewhere(failure.kind, facts);
  const at = item.at;
  const run: Record<FixAction, () => void> = {
    signIn: () => signIn(target, at, (onDone, onClose) => <SignInPanel hostId={hostId} target={{ name: failure.server, scope: facts?.scope, cwd: listCwd }} onDone={onDone} onClose={onClose} />),
    test: () => void testServer(target, at),
    reload: () => void reloadSession(target, at),
    open: () => openServer(target),
  };
  const button = (a: FixAction, i: number) => {
    const variant = i === 0 ? "secondary" : "ghost";
    switch (a) {
      case "signIn":
        return (
          <Button key={a} size="sm" variant={variant} icon={<KeyRound />} disabled={pending} onClick={run.signIn}>
            Sign in
          </Button>
        );
      case "test":
        return (
          <Button key={a} size="sm" variant={variant} icon={<FlaskConical />} disabled={pending} loading={busy === "test"} onClick={run.test}>
            Test
          </Button>
        );
      case "reload":
        return (
          <Button
            key={a}
            size="sm"
            variant={variant}
            icon={<RefreshCw />}
            disabled={pending}
            loading={busy === "reload"}
            onClick={run.reload}
            title={
              keepsCache
                ? "Reconnects the session's MCP servers. omp keeps the prompt cache: changed tools reach the agent at its next context refresh."
                : "Reconnects the session's MCP servers. If its tools changed, the agent's prompt cache breaks once."
            }
          >
            Reload MCP<span className="font-semibold text-mute-2">{keepsCache ? " · keeps cache" : " · may break cache"}</span>
          </Button>
        );
      case "open":
        return (
          <Button key={a} size="sm" variant={variant} icon={<ExternalLink />} disabled={pending} onClick={run.open}>
            Open server
          </Button>
        );
    }
  };
  return (
    <div className={pad}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Line failure={failure}>{(place.group?.count ?? 1) > 1 && <Note>{place.group?.count} calls</Note>}</Line>
        {online && actions.length > 0 && (
          <div className="ml-auto flex flex-wrap items-center gap-1.5 max-md:ml-8" aria-busy={pending || undefined}>
            {actions.map(button)}
          </div>
        )}
      </div>
      {listError && <Hint>{`Couldn't read the host's MCP servers here: ${[listError.message, listError.hint].filter(Boolean).join(" ")}`}</Hint>}
      {gone && facts && <Hint>Its folder is gone from the host: these fixes use the server set up for all projects.</Hint>}
      {facts === null && <Hint>{gone ? `Its folder is gone from the host, and no server named “${failure.server}” is set up for all projects.` : `No server named “${failure.server}” is set up for this folder any more.`}</Hint>}
      {facts?.enabled === false && <Hint>It's switched off: its state is on the MCP page.</Hint>}
      {elsewhere && <Hint>{elsewhere}</Hint>}
      {test && (test.startedAt !== undefined || test.error || (test.result && test.result.status !== "connected")) && (
        <TestOutcome className="ml-8" testing={test.startedAt} result={test.result} error={test.error} signIn={facts?.signIn ? run.signIn : undefined} />
      )}
      {!online && <Hint>The host is offline: its fixes come back when it does.</Hint>}
      {failure.kind === "timeout" && !test && <Hint>{TIMEOUT_HINT}</Hint>}
    </div>
  );
}
