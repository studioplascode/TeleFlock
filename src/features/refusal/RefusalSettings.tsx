import { ArrowDown, ArrowRight, ArrowUp, Lightbulb, Pencil, Plus, X } from "lucide-react";
import { useState } from "react";
import { toApiError } from "@/core";
import type { ModelInfo, RefusalRule } from "@/core/gen";
import { MAX_RULES } from "@/core/refusal";
import { Button, IconButton, toast } from "@/design";
import { useHostScope } from "@/features/settings/host";
import { SettingRow, Unknown } from "@/features/settings/parts";
import { useModels } from "@/features/session/header/useModels";
import { draftOf, moved, NEW_DRAFT, restored, ruleWords, sameRules, selectorName, suggestedRule, withRule, without } from "./model";
import { RuleEditor } from "./RuleEditor";
import { changeRules, useEnsureRules } from "./store";

interface Editing {
  /** The rule being changed; `null`: a new one. */
  index: number | null;
  rule?: RefusalRule;
}

/**
 * Settings → Agents → Refusal fallback: what a host does when the provider refuses a turn (`host.refusalFallback`,
 * `host.refusalFallbackSet`): the rules in the order they apply, add / change / remove / reorder, and the Opus → Sonnet
 * suggestion.
 */
export function RefusalFallbackRow() {
  const { id: hostId, online } = useHostScope();
  const state = useEnsureRules(hostId, online);
  const { catalog } = useModels(hostId, online);
  const models: readonly ModelInfo[] = catalog?.models ?? [];
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const rules = state?.rules ?? [];
  const ready = state?.phase === "ready";
  const suggestion = ready && online && !editing ? suggestedRule(models, rules) : undefined;

  /** Saves `change` of the host's rules as they are once other changes are in (`changeRules`). */
  const save = async (change: (now: readonly RefusalRule[]) => readonly RefusalRule[] | undefined, what: string): Promise<boolean> => {
    setSaving(true);
    try {
      await changeRules(hostId, change);
      return true;
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't ${what}`, description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
      return false;
    } finally {
      setSaving(false);
    }
  };
  /** A list made from the rules shown here: saved only while they are still the host's (else they show as they are now). */
  const asShown = (next: RefusalRule[]) => (now: readonly RefusalRule[]) => {
    if (!sameRules(now, rules)) throw new Error("The rules changed meanwhile: they show as they are now, so try again");
    return next;
  };
  const remove = async (at: number) => {
    const gone = rules[at];
    if (!gone || !(await save((now) => without(now, gone, at), "remove the rule"))) return;
    toast({
      title: `Removed: ${ruleWords(gone, models).when}`,
      status: "idle",
      duration: 8000,
      // back into the rules as they are then, at its place: what changed since stays
      action: { label: "Undo", onClick: () => void save((now) => restored(now, gone, at), "put the rule back") },
    });
  };

  const listed = ready && (rules.length > 0 || editing !== null);
  const below = (state?.notice || listed || suggestion) && (
    <div className="flex flex-col gap-3">
      {state?.notice && <p className="rounded-md bg-warn/8 px-3 py-2 text-xs font-semibold text-warn shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-warn)_35%,transparent)]">{state.notice}</p>}
      {listed && (
        <ol className="flex flex-col divide-y divide-line rounded-lg shadow-hairline">
          {rules.map((rule, i) =>
            editing?.index === i ? (
              <li key={i} className="p-2">
                <RuleEditor models={models} rules={rules} editing={i} initial={draftOf(rule)} saving={saving} onCancel={() => setEditing(null)} onSave={(next) => void save(asShown(withRule(rules, next, i)), "save the rule").then((ok) => ok && setEditing(null))} />
              </li>
            ) : (
              <RuleRow
                key={`${i}:${JSON.stringify(rule)}`}
                n={i + 1}
                rule={rule}
                models={models}
                last={i === rules.length - 1}
                busy={saving || !online || editing !== null}
                onEdit={() => setEditing({ index: i, rule })}
                onMove={(by) => void save(asShown(moved(rules, i, by)), "reorder the rules")}
                onRemove={() => void remove(i)}
              />
            ),
          )}
          {editing?.index === null && (
            <li className="p-2">
              <RuleEditor models={models} rules={rules} editing={null} initial={NEW_DRAFT} saving={saving} onCancel={() => setEditing(null)} onSave={(next) => void save(asShown(withRule(rules, next, null)), "add the rule").then((ok) => ok && setEditing(null))} />
            </li>
          )}
        </ol>
      )}
      {suggestion && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-accent/[0.07] px-3 py-2.5 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-accent)_28%,transparent)]">
          <Lightbulb className="size-4 shrink-0 text-accent-hi" aria-hidden />
          <div className="min-w-0 flex-1 basis-56 text-xs text-ink-2">
            <b className="text-ink">
              {selectorName(models, suggestion.from)} → {selectorName(models, suggestion.to)}
            </b>{" "}
            for cyber refusals. Sonnet's safety classifier is the newer one.
          </div>
          <Button size="sm" variant="secondary" icon={<Plus />} loading={saving} onClick={() => void save(asShown(withRule(rules, suggestion, null)), "add the rule")}>
            Add this rule
          </Button>
        </div>
      )}
    </div>
  );
  return (
    <SettingRow
      id="refusalFallback"
      about={state?.phase === "error" ? `Couldn't read the rules: ${state.error}` : ready && rules.length > 1 ? "The first rule that matches decides." : undefined}
      help={
        <>
          <p>When a provider refuses a turn (a cyber refusal, say), the host switches the agent to the model of the first rule that matches and goes on with the same turn, with no app open.</p>
          <p>Without a rule, a refusal stops the turn, as omp leaves it.</p>
        </>
      }
      below={below}
    >
      {ready
        ? !editing && (
            <Button size="sm" variant="secondary" icon={<Plus />} disabled={saving || rules.length >= MAX_RULES} onClick={() => setEditing({ index: null })}>
              Add rule
            </Button>
          )
        : !state && <Unknown className="h-8 w-24 rounded-sm" />}
    </SettingRow>
  );
}

function RuleRow({ n, rule, models, last, busy, onEdit, onMove, onRemove }: { n: number; rule: RefusalRule; models: readonly ModelInfo[]; last: boolean; busy: boolean; onEdit(): void; onMove(by: -1 | 1): void; onRemove(): void }) {
  const words = ruleWords(rule, models);
  const { when, to } = words;
  return (
    <li className="flex items-start gap-2.5 px-3 py-2.5 max-md:px-2.5">
      <span className="mt-px grid size-5 shrink-0 place-items-center rounded-full bg-ink/8 text-2xs font-bold text-mute tabular" aria-hidden>
        {n}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm font-bold text-ink">
          <span>{when}</span>
          <ArrowRight className="size-3.5 shrink-0 text-mute" aria-hidden />
          <span className="sr-only">goes to</span>
          <span>{to}</span>
        </div>
        <div className="text-xs text-mute">{words.then}</div>
      </div>
      <div className="flex shrink-0 items-center">
        {(n > 1 || !last) && (
          <>
            <IconButton size="sm" label={`Move rule ${n} up`} disabled={busy || n === 1} onClick={() => onMove(-1)}>
              <ArrowUp />
            </IconButton>
            <IconButton size="sm" label={`Move rule ${n} down`} disabled={busy || last} onClick={() => onMove(1)}>
              <ArrowDown />
            </IconButton>
          </>
        )}
        <IconButton size="sm" label={`Change rule ${n}`} disabled={busy} onClick={onEdit}>
          <Pencil />
        </IconButton>
        <IconButton size="sm" label={`Remove rule ${n}`} disabled={busy} onClick={onRemove}>
          <X />
        </IconButton>
      </div>
    </li>
  );
}
