import { ChevronDown } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import type { ModelInfo, PrFeedbackConfig, PrFeedbackConfigSetParams, PrFeedbackRepo, ReviewRequests, ThinkingLevel } from "@/core/gen";
import { Button, cn, Select, type SelectOption, Switch, Textarea } from "@/design";
import { providerName } from "@/features/accounts/providers";
import { useModels } from "@/features/session/header/useModels";
import { useChange, useHostScope } from "@/features/settings/host";
import { Row, Section, SettingRow, THINKING } from "@/features/settings/parts";

const NONE = "__none";
/** As much of the user's words as the row's line shows. */
const FOCUS_SHOWN = 60;

type Save = (patch: PrFeedbackConfigSetParams) => Promise<void>;

/**
 * Settings → Pull requests, on a host (`PrFeedbackRepo.reviews`, architecture §3.39; hosts ≥ 0.10.4): in which of the
 * watched repositories an agent reviews what the user is asked to review, with which model, and what else it looks at.
 */
export function ReviewRequestsSection({ config, save }: { config: PrFeedbackConfig | undefined; save: Save }) {
  const repos = config?.enabled ? config.repos.filter((r) => r.on && r.reviews) : [];
  return (
    <Section settings={["reviewRequests"]}>
      <SettingRow
        id="reviewRequests"
        help={
          <>
            <p>The agent works in a worktree of its own at the pull request's commit, reads and tests the change, and presents it with its findings. You approve it on GitHub from here, or have the agent push what you want changed; its author is asked nothing. Approved, merged or closed, the agent is marked done and its worktree goes.</p>
            <p>Only when you are asked by name, not a team of yours. What was open before, drafts, and pull requests with code from outside wait for your tap. From outside is what comes from people who can't push to the repository, or from a fork that isn't its author's; an agent only reads it and runs none of it.</p>
            <p>Every review is an agent like any other and uses your plan's limits. Switch it on on one host only: each one with it reviews.</p>
          </>
        }
        below={
          config && (
            <div className="flex flex-col divide-y divide-line rounded-lg bg-ink/[0.025] px-4 shadow-hairline max-md:px-3">
              {repos.length > 0 ? (
                repos.map((r) => <RepoRow key={r.repo} repo={r} save={save} />)
              ) : (
                <p className="py-3 text-xs text-mute">{config.enabled ? "Watch a GitHub repository above first." : "Switch on pull request feedback above first: it watches your repositories."}</p>
              )}
            </div>
          )
        }
      />
    </Section>
  );
}

const OFF: ReviewRequests = { on: false };

function RepoRow({ repo, save }: { repo: PrFeedbackRepo; save: Save }) {
  const said = repo.reviews ?? OFF;
  const { shown: on, change } = useChange(said.on, "review requests");
  const [open, setOpen] = useState(false);
  const models = useHostModels();
  const send = (patch: Partial<ReviewRequests>) => save({ repo: { repo: repo.repo, forge: repo.forge, reviews: { ...said, ...patch } } });
  const focus = said.focus?.trim();
  const about = [
    said.model ? (models.find((m) => `${m.provider}/${m.id}` === said.model)?.label ?? said.model) : "omp's default model",
    said.thinking && `thinking ${said.thinking}`,
    focus && `“${focus.length > FOCUS_SHOWN ? `${focus.slice(0, FOCUS_SHOWN).trimEnd()}…` : focus}”`,
  ];
  return (
    <Row label={<span className="[overflow-wrap:anywhere]">{repo.repo}</span>} about={on && about.filter(Boolean).join(" · ")} below={on && open && <Options said={said} models={models} repo={repo.repo} send={send} />}>
      {on && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Options for reviews in ${repo.repo}`}
          aria-expanded={open}
          trailing={<ChevronDown className={cn("transition-transform", open && "rotate-180")} />}
          onClick={() => setOpen(!open)}
        >
          <span className="max-md:hidden">Options</span>
        </Button>
      )}
      <Switch checked={on === true} onCheckedChange={(next) => change(next, () => send({ on: next }))} label={`An agent reviews first in ${repo.repo}`} />
    </Row>
  );
}

function useHostModels(): readonly ModelInfo[] {
  const { id, online } = useHostScope();
  const { catalog } = useModels(id, online);
  return useMemo(() => catalog?.models ?? [], [catalog]);
}

function Options({ said, models, repo, send }: { said: ReviewRequests; models: readonly ModelInfo[]; repo: string; send(patch: Partial<ReviewRequests>): Promise<void> }) {
  const model = useChange(said.model ?? NONE, "the model");
  const thinking = useChange<string>(said.thinking ?? NONE, "the thinking level");
  const focus = useChange(said.focus ?? "", "what to look at");
  const [draft, setDraft] = useState(focus.shown ?? "");
  useEffect(() => setDraft(focus.shown ?? ""), [focus.shown]);
  const save = () => {
    const next = draft.trim();
    if (next !== (focus.shown ?? "")) focus.change(next, () => send({ focus: next || undefined }));
  };
  // Back takes the page away with the field still open.
  const leave = useEffectEvent(save);
  useEffect(() => () => leave(), []);
  const options: SelectOption[] = [
    { value: NONE, label: "omp's default", hint: "Whatever omp is configured to use" },
    ...models.map((m) => ({ value: `${m.provider}/${m.id}`, label: m.label ?? m.id, hint: providerName(m.provider) })),
  ];
  if (said.model && !options.some((o) => o.value === said.model)) options.push({ value: said.model, label: said.model, hint: "saved" });
  return (
    <div className="flex flex-col divide-y divide-line">
      <Row label="Model" wide>
        <Select
          className="w-60"
          value={model.shown ?? NONE}
          options={options}
          onValueChange={(v) => model.change(v, () => send({ model: v === NONE ? undefined : v }))}
          aria-label={`Model for reviews in ${repo}`}
        />
      </Row>
      <Row label="Thinking" wide>
        <Select
          className="w-40"
          value={thinking.shown ?? NONE}
          options={[{ value: NONE, label: "Model default" }, ...THINKING.map((t) => ({ value: t, label: t }))]}
          onValueChange={(v) => thinking.change(v, () => send({ thinking: v === NONE ? undefined : (v as ThinkingLevel) }))}
          aria-label={`Thinking for reviews in ${repo}`}
        />
      </Row>
      <Row
        label="Also look at"
        about="In your words, for every review here."
        below={
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={save}
            placeholder="Migrations must run on a live database. Texts for users are German."
            maxHeight={160}
            aria-label={`What reviews in ${repo} also look at`}
          />
        }
      />
    </div>
  );
}
