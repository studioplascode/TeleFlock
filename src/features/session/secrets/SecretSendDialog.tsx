import { Lock, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { core, parseAgentKey, useAgent } from "@/core";
import type { Delivery, SecretList } from "@/core/gen";
import { Button, cn, DialogContent, Field, Input, useIsMobile } from "@/design";
import { haptic } from "@/features/shell/haptics";
import { hostCall, usePending } from "../api";
import { SecretField } from "./SecretField";
import { MASKING_TEXT, replacedName, secretNameError, secretValueError } from "./secrets";

/**
 * "Send a secret": a name, the value (masked, Reveal, one line or several) and a note. tf-hostd
 * stores it in a file only the user can read and tells the agent its path (and omp's placeholder)
 * the way the composer sends: a steer while the agent works, or after the turn. The value is this
 * dialog's state only; it is gone when the dialog closes.
 */
export function SecretSendContent({ agentKey, close }: { agentKey: string; close(): void }) {
  const mobile = useIsMobile();
  const { hostId, agentId } = parseAgentKey(agentKey);
  const agent = useAgent(agentKey);
  const working = agent?.column === "running" || agent?.live.streaming === true || agent?.live.tool != null;
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [multiline, setMultiline] = useState(false);
  const [note, setNote] = useState("");
  const [later, setLater] = useState(false);
  const [tried, setTried] = useState(false);
  const [list, setList] = useState<SecretList>();
  const [busy, run] = usePending();
  useEffect(() => {
    core.host(hostId).call("agent.secrets", { agentId }).then(setList, () => setList(undefined));
  }, [hostId, agentId]);
  const nameError = secretNameError(name.trim());
  const valueError = secretValueError(value);
  const replaces = replacedName(name.trim(), list?.secrets.map((s) => s.name) ?? []);
  const send = async () => {
    setTried(true);
    if (nameError || valueError || busy) return;
    const deliver: Delivery = working && later ? "followUp" : "auto";
    const res = await run(hostCall(hostId, "agent.secretSend", { agentId, name: name.trim(), value, note: note.trim() || undefined, deliver }, { failure: "Secret not sent" }));
    if (!res.ok) return haptic("warning");
    haptic("success");
    setValue("");
    close();
  };
  return (
    <DialogContent
      icon={<Lock />}
      title="Send a secret"
      description="A password, a token or a key file for this agent. It goes into a file only you can read on the host; the agent gets its path, never the value in the chat."
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Send />} onClick={() => void send()} loading={busy} disabled={busy}>
            {working && later ? "Send after this turn" : working ? "Send now" : "Send"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Name" hint={replaces ? `replaces ${replaces}` : undefined} error={tried ? (nameError ?? undefined) : undefined}>
          {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. STAGING_DB_PASSWORD" autoComplete="off" spellCheck={false} className="font-mono" autoFocus={!mobile} invalid={tried && !!nameError} />}
        </Field>
        <Field label="Value" error={tried ? (valueError ?? undefined) : undefined}>
          {(id) => <SecretField id={id} value={value} onChange={setValue} multiline={multiline} onSubmit={() => void send()} />}
        </Field>
        {/* On a touch screen the row is the checkbox's target, 32 px tall: its text stays where it is (the margins take the growth back). */}
        <label className="-mt-2 flex items-center gap-2 text-xs font-semibold text-mute [@media(hover:none)]:-mt-4 [@media(hover:none)]:-mb-2 [@media(hover:none)]:min-h-8">
          <input type="checkbox" checked={multiline} onChange={(e) => setMultiline(e.target.checked)} className="accent-accent" />
          Several lines (a key file, a certificate)
        </label>
        <Field label="Note" hint="optional, the agent reads it">
          {(id) => <Input id={id} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What it is for" maxLength={500} />}
        </Field>
        {working && (
          <div role="radiogroup" aria-label="When the agent hears of it" className="grid grid-cols-2 gap-1 rounded-md well p-1 text-xs font-bold">
            {[
              { v: false, label: "Steer now" },
              { v: true, label: "After this turn" },
            ].map((o) => (
              <button key={o.label} type="button" role="radio" aria-checked={later === o.v} onClick={() => setLater(o.v)} className={cn("min-h-9 rounded-sm focus-ring", later === o.v ? "bg-tile-4 text-ink shadow-d1" : "text-mute")}>
                {o.label}
              </button>
            ))}
          </div>
        )}
        {list && <p className="text-2xs font-semibold text-mute">{MASKING_TEXT[list.masking]}</p>}
      </div>
    </DialogContent>
  );
}
