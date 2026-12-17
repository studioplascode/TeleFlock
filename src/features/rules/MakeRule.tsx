import { ScrollText } from "lucide-react";
import { type KeyboardEvent, useContext, useState } from "react";
import { type CoreState, navigate, useCore } from "@/core";
import { Button, Textarea, Tooltip, toast, useIsMobile } from "@/design";
import { hostCall } from "@/features/session/api";
import { SessionCtx } from "@/features/session/context";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { OMFG_MAX, omfgCommand } from "./model";
import { Code } from "./parts";

/** A live omp session on an online host that takes input now: `/omfg` can run there. */
function takesSlash(s: CoreState, key: string): boolean {
  const a = s.agents[key];
  if (!a || a.kind !== "omp" || a.parked || a.omp?.link !== "live" || a.omp.fresh?.restartingSince !== undefined) return false;
  if (s.status[a.hostId]?.phase !== "online") return false;
  const caps = s.sessions[key]?.meta?.caps;
  return !!caps && (caps.prompt || caps.steer || caps.followUp);
}

function MakeRuleDialog({ hostId, agentId, text, onClose }: { hostId: string; agentId: string; text: string; onClose(): void }) {
  const mobile = useIsMobile();
  const [draft, setDraft] = useState(text);
  const [sending, setSending] = useState(false);
  const line = draft.replace(/\s+/g, " ").trim();
  const send = async () => {
    if (!line || sending) return;
    setSending(true);
    const r = await hostCall(hostId, "agent.slash", { agentId, command: omfgCommand(draft) }, { failure: "Couldn't send /omfg" });
    setSending(false);
    if (!r.ok) return;
    toast({
      title: "Sent /omfg",
      description: "omp writes the rule and shows it to you, then asks where to save it.",
      status: "done",
      duration: 6000,
      action: { label: "Rules", onClick: () => navigate({ name: "rules", hostId }) },
    });
    onClose();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void send();
    }
  };
  return (
    <ResponsiveDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Make a rule from this"
      description="omp's /omfg turns a complaint into a rule that catches it next time. omp shows you the rule first, then asks where to save it: this project or every project."
      icon={<ScrollText />}
      width={560}
      footer={
        <div className="flex w-full items-center justify-end gap-2">
          {!mobile && (
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button variant="primary" icon={<ScrollText />} loading={sending} disabled={!line} onClick={() => void send()} className={mobile ? "flex-1" : undefined}>
            Make rule
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-2 pb-1">
        <Textarea aria-label="The complaint" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKeyDown} autoFocus={!mobile} maxHeight={240} className="text-sm" />
        <p className="text-2xs text-mute-2">
          Sent as <Code>/omfg …</Code> on one line{line.length > OMFG_MAX ? `, its first ${OMFG_MAX} characters` : ""}. Say what went wrong and what to do instead.
        </p>
      </div>
    </ResponsiveDialog>
  );
}

/**
 * "Make a rule from this" on the user's own message in a live omp session (hover; always shown on
 * touch screens): the message, editable, goes to omp's `/omfg`, which forges a rule from it.
 * Nothing where the session can't take a command (parked, ended, read-only, its host offline).
 */
export function MakeRuleButton({ text }: { text: string }) {
  const session = useContext(SessionCtx);
  const can = useCore((s) => !!session && takesSlash(s, session.key));
  const [open, setOpen] = useState(false);
  if (!session || !can || !text.trim()) return null;
  return (
    <>
      <Tooltip content="Make a rule from this">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Make a rule from this"
          className="pressable focus-ring grid size-5 shrink-0 place-items-center rounded-xs text-mute opacity-0 transition-opacity group-hover/msg:opacity-100 hover:text-ink focus-visible:opacity-100 [@media(pointer:coarse)]:-my-1.5 [@media(pointer:coarse)]:size-8 [@media(pointer:coarse)]:opacity-100"
        >
          <ScrollText className="size-3" />
        </button>
      </Tooltip>
      {open && <MakeRuleDialog hostId={session.hostId} agentId={session.agentId} text={text} onClose={() => setOpen(false)} />}
    </>
  );
}
