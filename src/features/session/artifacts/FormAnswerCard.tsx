import { ChevronDown, Globe, ListChecks } from "lucide-react";
import { useContext, useState } from "react";
import { type FormAnswer, revealHidden } from "@/core/formAnswer";
import { Button, cn, useIsMobile } from "@/design";
import { SessionCtx } from "../context";
import { useOpenOnFind } from "../find/reveal";
import { FieldRow } from "./FormSheet";
import { ANSWER_CARD, presentedBy } from "./formSend";
import { longValues } from "./forms";
import { openDoc } from "./viewer";

/**
 * The user's message that answered a form in a presented page (`core/formAnswer.ts`), shown as
 * what it is: the document (title, version), the form, who presented it, the values as plain text
 * (never as markup: they came from an agent-written page; characters a reader can't see written
 * out, as the agent reads them), the fields the page sent without showing them first, and Open
 * document. Only a message that is exactly a form answer is shown so (`formSend.ts` `answerOf`).
 * Find searches what it shows (`answerTexts`; its chrome is left out) and opens it all on a match.
 * Open document names no presenter: the row's text is a user message's, so the viewer takes who
 * presented the page from the session's own `present` row (else not known).
 */
export function FormAnswerCard({ id, answer }: { id: string; answer: FormAnswer }) {
  const session = useContext(SessionCtx);
  const mobile = useIsMobile();
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  useOpenOnFind(id, () => {
    setAll(true);
    setOpen(new Set(longValues(answer.fields)));
  });
  const long = answer.fields.length > ANSWER_CARD.fields || answer.fields.some((f) => Array.isArray(f.value) && f.value.length > ANSWER_CARD.values);
  // What the page sent without showing it first (as the sheet showed it), then the rest.
  const ordered = [...answer.fields.map((f, i) => ({ f, i })).filter(({ f }) => f.hidden), ...answer.fields.map((f, i) => ({ f, i })).filter(({ f }) => !f.hidden)];
  const fields = (all ? ordered : ordered.slice(0, ANSWER_CARD.fields)).map(({ f, i }) =>
    !all && Array.isArray(f.value) && f.value.length > ANSWER_CARD.values
      ? { i, f: { ...f, value: f.value.slice(0, ANSWER_CARD.values) }, more: f.value.length - ANSWER_CARD.values }
      : { i, f, more: 0 },
  );
  return (
    <div
      data-form-answer={answer.form}
      className="w-full max-w-[min(560px,88%)] overflow-hidden rounded-[20px] rounded-tr-[8px] bg-tile-4 shadow-[inset_0_1px_0_rgb(255_255_255/0.06),var(--shadow-d1)] max-md:max-w-[92%] max-md:rounded-[18px] max-md:rounded-tr-[6px]"
    >
      <div className="flex items-start gap-2.5 px-4 pt-3 pb-2.5 max-md:px-3.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-review/14 text-review" aria-hidden>
          <ListChecks className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div data-find-skip className="flex items-center gap-1.5 text-[10.5px] font-bold tracking-wider text-mute uppercase">
            Form answer
            {answer.update && (
              <span className="rounded-full bg-accent/14 px-1.5 py-px text-[9.5px] text-accent-hi" title={`Replaces the answer sent at ${answer.update}`}>
                update
              </span>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13.5px] font-bold text-ink" title={revealHidden(answer.title)}>
              {revealHidden(answer.title) || answer.document}
            </span>
            {answer.version && (
              <span data-find-skip className="shrink-0 rounded-full bg-ink/[0.07] px-1.5 text-[10.5px] font-bold text-mute tabular">
                v{answer.version}
              </span>
            )}
          </div>
          <div className="text-[11.5px] font-semibold text-mute-2 [overflow-wrap:anywhere]">
            form “{revealHidden(answer.form)}” · {presentedBy(answer)}
          </div>
        </div>
      </div>
      {fields.length > 0 && (
        <div className="divide-y divide-line/70 border-t border-line/70 px-4 max-md:px-3.5">
          {fields.map(({ f, i, more }) => (
            <div key={f.name}>
              <FieldRow field={f} index={i} marks={answer.marks} dense open={open} onOpen={(k) => setOpen((s) => new Set(s).add(k))} />
              {more > 0 && (
                <div data-find-skip className="-mt-1 pb-1.5 pl-5.5 text-[11.5px] font-semibold text-mute-2">
                  and {more} more
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {(long || session) && (
        <div data-find-skip className="flex items-center gap-2 border-t border-line/70 px-2.5 py-1.5">
          {long && (
            <button type="button" aria-expanded={all} onClick={() => setAll((a) => !a)} className="focus-ring flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] font-semibold text-mute hover:text-ink">
              <ChevronDown className={cn("size-3 transition-transform", !all && "-rotate-90")} />
              {all ? "Show less" : `Show all ${answer.fields.length > ANSWER_CARD.fields ? `${answer.fields.length} fields` : "answers"}`}
            </button>
          )}
          {session && (
            <Button
              size="sm"
              variant="ghost"
              icon={<Globe />}
              className="ml-auto"
              onClick={() => openDoc({ agentKey: session.key, kind: "local", name: answer.document, as: "html", title: answer.title || undefined }, mobile)}
            >
              Open document
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
