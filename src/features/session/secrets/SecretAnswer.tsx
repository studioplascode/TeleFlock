import { KeyRound, Lock, Send, X } from "lucide-react";
import { useState } from "react";
import { parseAgentKey, useAgent } from "@/core";
import type { SecretAsk, UiRequest } from "@/core/gen";
import { Button, cn, Elapsed } from "@/design";
import { AskCountdown } from "@/features/autoAnswer/AskCountdown";
import { haptic } from "@/features/shell/haptics";
import { hostCall, usePending } from "../api";
import { Markdown } from "../markdown/Markdown";
import { SecretField } from "./SecretField";

/** Someone is writing: a note, an answer, a message. The message box has the keyboard in every open session; an empty one is nobody's writing. */
function writing(): boolean {
  const el = document.activeElement;
  return (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && (el.value !== "" || !("ownUndo" in el.dataset));
}

/**
 * The answer to an agent's `request_secret` (or one of omp's own secret prompts): a masked field,
 * Send and Decline. The value stays in this component's state until it is sent (never a draft), and
 * tf-hostd passes it on to the agent's omp without keeping it.
 */
function SecretAnswerForm({ agentKey, requestId, secret, tone, onDone }: { agentKey: string; requestId: string; secret: SecretAsk; tone?: "sun"; onDone?(): void }) {
  const { hostId, agentId } = parseAgentKey(agentKey);
  const [value, setValue] = useState("");
  // The request comes when the agent makes it: it takes the keyboard from nobody who is typing.
  const [takesKeyboard] = useState(() => !writing());
  const [done, setDone] = useState<"sent" | "declined" | null>(null);
  const [busy, run] = usePending();
  const answer = async (cancel: boolean) => {
    if (busy || done || (!cancel && value === "")) return;
    const res = await run(
      hostCall(hostId, "agent.answer", { agentId, requestId, answer: cancel ? { choices: [], cancel: true, chat: false } : { choices: [], text: value, cancel: false, chat: false } }, { failure: cancel ? "Couldn't decline" : "Secret not delivered" }),
    );
    if (!res.ok) return haptic("warning");
    haptic("success");
    setValue("");
    setDone(cancel ? "declined" : "sent");
    onDone?.();
  };
  if (done) {
    return (
      <p className="flex items-center gap-2 text-sm font-bold" role="status">
        <Lock className="size-4" aria-hidden />
        {done === "sent" ? `${secret.name ?? "The secret"} is stored for the agent` : "Declined"}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <SecretField value={value} onChange={setValue} multiline={secret.multiline} tone={tone} autoFocus={takesKeyboard} placeholder={secret.multiline ? "Paste it (several lines)" : "Type or paste it"} onSubmit={() => void answer(false)} />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={tone === "sun" ? "secondary" : "primary"} size="sm" icon={<Send />} onClick={() => void answer(false)} disabled={value === "" || busy} loading={busy}>
          Give it
        </Button>
        <Button variant="ghost" size="sm" icon={<X />} onClick={() => void answer(true)} disabled={busy} className={tone === "sun" ? "text-on-sun" : undefined}>
          Decline
        </Button>
        <span className={cn("text-2xs font-semibold", tone === "sun" ? "text-on-sun" : "text-mute")}>Stored in a file only you can read; never shown in the chat.</span>
      </div>
    </div>
  );
}

/** The session's card for a pending secret request (SessionPane draws it in place of the ask card). */
export function SecretAskCard({ agentKey, request, compact = false }: { agentKey: string; request: UiRequest; compact?: boolean }) {
  const needs = useAgent(agentKey)?.needs;
  const secret = request.secret ?? {};
  return (
    <section
      aria-label={request.title}
      data-status="needs-you"
      className={cn(
        "surface-sun relative isolate overflow-hidden text-on-sun",
        compact ? "rounded-[24px] px-3.5 pt-3 pb-3.5" : "rounded-tile px-5 pt-4 pb-5",
      )}
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="inline-flex items-center gap-2 rounded-full bg-sun-well/25 px-2.5 py-1 text-[11px] font-extrabold tracking-wide">
          <KeyRound className="size-3.5" aria-hidden />
          Secret wanted
          {needs?.since != null && (
            <span className="font-semibold opacity-80">
              · <Elapsed since={needs.since} />
            </span>
          )}
        </span>
        {secret.name && <code className="rounded-xs bg-sun-well/25 px-1.5 py-0.5 font-mono text-[12px] font-bold">{secret.name}</code>}
      </div>
      <h2 className={cn("mt-2 font-extrabold", compact ? "text-[15px]" : "text-lg")}>{secret.name ? `The agent asks for ${secret.name}` : request.title}</h2>
      {secret.reason && <p className="mt-1 text-sm font-semibold">{secret.reason}</p>}
      {request.context && (
        <div className="mt-2 line-clamp-4 text-sm">
          <Markdown text={request.context} />
        </div>
      )}
      <div className="mt-3">
        <SecretAnswerForm agentKey={agentKey} requestId={request.id} secret={secret} tone="sun" />
      </div>
      {/* decide for me declines it once nobody could be reached (§3.23) */}
      <AskCountdown agentKey={agentKey} requestId={request.id} compact={compact} />
    </section>
  );
}

/** The board's and the inbox's answer controls for a pending secret request. */
export function SecretQuickAnswer({ agentKey, onAnswered }: { agentKey: string; mobile?: boolean; onAnswered?(): void }) {
  const needs = useAgent(agentKey)?.needs;
  if (!needs?.secret || !needs.requestId) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs font-semibold text-ink-2">
        {needs.secret.name ? (
          <>
            Wants <code className="font-mono font-bold">{needs.secret.name}</code>
          </>
        ) : (
          needs.question
        )}
        {needs.secret.reason ? ` · ${needs.secret.reason}` : ""}
      </p>
      <SecretAnswerForm key={needs.requestId} agentKey={agentKey} requestId={needs.requestId} secret={needs.secret} onDone={onAnswered} />
    </div>
  );
}
