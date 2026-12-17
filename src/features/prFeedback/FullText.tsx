import { FileText, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, Spinner } from "@/design";
import { ResponsiveDialog } from "@/features/workspace/shared/ResponsiveDialog";
import { fullText } from "./api";

/**
 * Full text: exactly what Send hands to the agent for these comments (`prFeedback.send` as a dry run), as
 * plain text, so what the forge's page doesn't show (image alt text, colored or collapsed text, a link's
 * address) is read before it goes. `onSend` (absent for what auto-send took) sends the same comments.
 */
export function FullTextDialog({
  hostId,
  agentId,
  agentName,
  ids,
  sendLabel,
  onSend,
  onClose,
}: {
  hostId: string;
  agentId: string;
  agentName: string;
  ids: readonly string[];
  sendLabel: string;
  onSend?: () => Promise<unknown>;
  onClose(): void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read once per set of comments, whatever the caller's close callback is this render.
  const close = useRef(onClose);
  close.current = onClose;
  const key = ids.join("\n");
  useEffect(() => {
    let live = true;
    void fullText(hostId, agentId, key.split("\n")).then((t) => {
      if (!live) return;
      if (t === undefined) close.current();
      else setText(t);
    });
    return () => {
      live = false;
    };
  }, [hostId, agentId, key]);
  const send = async () => {
    if (!onSend) return;
    setBusy(true);
    try {
      await onSend();
      onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResponsiveDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`What ${agentName} gets`}
      description="The whole message as plain text, with what the forge's page doesn't show."
      icon={<FileText />}
      width={680}
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {onSend && (
            <Button variant="primary" icon={<Send />} loading={busy} disabled={text === null} onClick={() => void send()}>
              {sendLabel}
            </Button>
          )}
        </div>
      }
    >
      {text === null ? (
        <div className="flex justify-center py-8">
          <Spinner label="Reading the full text" />
        </div>
      ) : (
        <pre data-testid="pr-feedback-full-text" className="max-h-[60vh] overflow-auto rounded-md bg-bg-deep p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-ink-2 select-text shadow-[inset_0_0_0_1px_var(--color-line)]">
          {text}
        </pre>
      )}
    </ResponsiveDialog>
  );
}
