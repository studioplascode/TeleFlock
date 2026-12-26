import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { core } from "@/core";
import type { PrFeedbackConfig, PrFeedbackConfigSetParams, PrFeedbackRepo, PrFeedbackRepoRef } from "@/core/gen";
import { Button, cn, Select, Switch } from "@/design";
import { ReviewRequestsSection } from "@/features/pulls/ReviewRequestsSettings";
import { useChange, useHostScope, useHostSetting } from "@/features/settings/host";
import { CommitInput, HostSwitch, Row, Section, SettingRow } from "@/features/settings/parts";

const ROUNDS = Array.from({ length: 10 }, (_, n) => ({ value: String(n + 1), label: n === 0 ? "1 round" : `${n + 1} rounds` }));

type Repo = PrFeedbackRepo | PrFeedbackRepoRef;
type RepoChange = NonNullable<PrFeedbackConfigSetParams["repo"]>;
type Save = (patch: PrFeedbackConfigSetParams) => Promise<void>;

/**
 * Settings → Pull requests, on a host (`prFeedback.config`, `prFeedback.configSet`; hosts ≥ 0.10.0): the host's
 * switch (off by default), then each repository of its agents: watched or not, and what is done with its feedback.
 */
export function PrFeedbackPage() {
  const { id } = useHostScope();
  const { value, error, put } = useHostSetting("prFeedback.config");
  const { shown, change } = useChange(value?.enabled, "pull request feedback");
  const save: Save = async (patch) => put(await core.host(id).call("prFeedback.configSet", patch));
  return (
    <>
      <Section settings={["prFeedback"]}>
        <SettingRow
          id="prFeedback"
          about={error && `Couldn't read it: ${error}`}
          help={
            <>
              <p>An agent at work gets it as chips above its message box, one that is done through a Revive button in the Inbox. New comments on the issue it was started from count too.</p>
              <p>A comment made with this host's gh or glab account shows as @you (you or one of your agents wrote it) and waits for your Send. An agent's own comments don't come back to it.</p>
            </>
          }
        >
          <HostSwitch on={shown} failed={!!error} onChange={(enabled) => change(enabled, () => save({ enabled }))} label="Pull request feedback" />
        </SettingRow>
      </Section>
      {value?.enabled && <Repositories config={value} save={save} />}
      <ReviewRequestsSection config={value} save={save} />
    </>
  );
}

const keyOf = (r: PrFeedbackRepoRef) => `${r.forge ?? "github"}:${r.repo}`;

function Repositories({ config, save }: { config: PrFeedbackConfig; save: Save }) {
  const repos: Repo[] = [...config.repos, ...config.suggested];
  return (
    <Section title="Repositories to watch">
      {repos.length === 0 && <p className="py-3 text-xs text-mute-2">No GitHub or GitLab repository is open on this host yet.</p>}
      {repos.map((r) => (
        <RepoRow key={keyOf(r)} repo={r} save={save} />
      ))}
    </Section>
  );
}

/** One repository: watched or not, and while it is, what its feedback does (behind its options, said in one line). */
function RepoRow({ repo, save }: { repo: Repo; save: Save }) {
  const set = "on" in repo ? repo : undefined;
  const ref = { repo: repo.repo, forge: repo.forge };
  const { shown: on, change } = useChange(set?.on === true, repo.repo);
  const [open, setOpen] = useState(false);
  const send = (patch: Partial<RepoChange>) => save({ repo: { ...ref, ...patch } });
  const handling = set?.autoSend ? `Sent by itself, up to ${set.maxRounds} ${set.maxRounds === 1 ? "round" : "rounds"}` : "Waits for your Send";
  return (
    <Row
      label={<span className="[overflow-wrap:anywhere]">{repo.repo}</span>}
      about={set?.on && `${handling}${set.issues ? " · issue comments too" : ""}`}
      below={set?.on && open && <RepoOptions repo={set} send={send} />}
    >
      {set?.on && (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Options for ${repo.repo}`}
          aria-expanded={open}
          trailing={<ChevronDown className={cn("transition-transform", open && "rotate-180")} />}
          onClick={() => setOpen(!open)}
        >
          <span className="max-md:hidden">Options</span>
        </Button>
      )}
      <Switch checked={on === true} onCheckedChange={(next) => change(next, () => send({ on: next }))} label={`Watch ${repo.repo}`} />
    </Row>
  );
}

function RepoOptions({ repo, send }: { repo: PrFeedbackRepo; send(patch: Partial<RepoChange>): Promise<void> }) {
  const gitlab = repo.forge === "gitlab";
  const requests = gitlab ? "merge request" : "pull request";
  const issues = useChange(repo.issues, "issue comments");
  const auto = useChange(repo.autoSend, "auto-send");
  const rounds = useChange(repo.maxRounds, "the rounds");
  const bots = useChange(repo.bots.join(", "), "the bots");
  return (
    <div className="flex flex-col divide-y divide-line rounded-lg bg-ink/[0.025] px-4 shadow-hairline max-md:px-3">
      <Row label="Issue comments" about="New comments on the issue an agent was started from, until a day after it is done.">
        <Switch checked={issues.shown === true} onCheckedChange={(on) => issues.change(on, () => send({ issues: on }))} label={`Issue comments in ${repo.repo}`} />
      </Row>
      <Row
        label="Send by itself"
        about="From people with write access and the review bots below."
        help={
          <>
            <p>After that many rounds for one {requests}, the agent's card asks you instead.</p>
            <p>Anyone else's feedback, and issue comments made with this host's {gitlab ? "glab" : "gh"} account, always wait for your tap.</p>
          </>
        }
      >
        <Switch checked={auto.shown === true} onCheckedChange={(on) => auto.change(on, () => send({ autoSend: on }))} label={`Auto-send in ${repo.repo}`} />
      </Row>
      {auto.shown && (
        <>
          <Row label="At most" about={`For one ${requests} or issue, before it waits for you.`} wide>
            <Select
              className="w-36"
              value={String(rounds.shown)}
              options={ROUNDS}
              onValueChange={(v) => rounds.change(Number(v), () => send({ maxRounds: Number(v) }))}
              aria-label={`Auto-send rounds in ${repo.repo}`}
            />
          </Row>
          <Row label="Review bots" about="By their login, separated by commas." wide>
            <CommitInput
              value={bots.shown ?? ""}
              aria-label={`Review bots of ${repo.repo}`}
              placeholder="coderabbitai[bot]"
              className="min-w-64 max-md:min-w-0"
              onCommit={(v) => {
                const list = v.split(/[,\s]+/).filter(Boolean);
                bots.change(list.join(", "), () => send({ bots: list }));
              }}
            />
          </Row>
        </>
      )}
    </div>
  );
}
