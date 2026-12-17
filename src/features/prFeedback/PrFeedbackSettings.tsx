import { MessageSquareText } from "lucide-react";
import { useEffect, useState } from "react";
import { core, toApiError, useHostIds, useHosts } from "@/core";
import type { PrFeedbackConfig, PrFeedbackConfigSetParams, PrFeedbackRepo, PrFeedbackRepoRef } from "@/core/gen";
import { Select, Switch, toast } from "@/design";
import { CommitInput, Row, Section } from "@/features/settings/parts";

const ROUNDS = Array.from({ length: 10 }, (_, n) => ({ value: String(n + 1), label: n === 0 ? "1 round" : `${n + 1} rounds` }));

/**
 * Settings → PR feedback, per host (`prFeedback.config`, `prFeedback.configSet`; hosts ≥ 0.10.0): the
 * host's switch (off by default), then each repository of its agents: watched or not, "Issue comments"
 * (the issues its agents were started from; on by default), and "Auto-send from collaborators and
 * review bots" with its rounds per pull request and its bots.
 */
export function PrFeedbackSettings({ index }: { index: number }) {
  const ids = useHostIds();
  return (
    <Section
      index={index}
      icon={<MessageSquareText />}
      title="PR feedback"
      description="Reviews and comments others leave on the pull requests agents opened, and new comments on the issues agents were started from, reach those agents: queued chips on a live agent, a Revive button in the Inbox for a done one."
    >
      {ids.length === 0 ? <p className="py-2 text-sm text-mute-2">No hosts yet.</p> : ids.map((id) => <HostRows key={id} hostId={id} />)}
    </Section>
  );
}

function HostRows({ hostId }: { hostId: string }) {
  const name = useHosts((h) => h.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const online = useHosts((h) => h.status[hostId]?.phase === "online");
  const [config, setConfig] = useState<PrFeedbackConfig | null>(null);
  const [old, setOld] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!online) return;
    let live = true;
    core
      .host(hostId)
      .call("prFeedback.config", {})
      .then(
        (c) => {
          if (!live) return;
          setConfig(c);
          setOld(false);
          setError(null);
        },
        (e: unknown) => {
          if (!live) return;
          const err = toApiError(e);
          if (err.code === "unknown_method") setOld(true);
          else setError(err.message);
        },
      );
    return () => {
      live = false;
    };
  }, [hostId, online]);

  const save = async (patch: PrFeedbackConfigSetParams, what: string) => {
    setSaving(true);
    try {
      setConfig(await core.host(hostId).call("prFeedback.configSet", patch));
    } catch (e) {
      const err = toApiError(e);
      toast({ title: `Couldn't change ${what}`, description: err.hint ? `${err.message} — ${err.hint}` : err.message, status: "error" });
    } finally {
      setSaving(false);
    }
  };

  const disabled = !online || old || config === null || saving;
  const description = !online
    ? "Connect the host to change it."
    : old
      ? "Needs TeleFlock 0.10.0 or newer on this host."
      : (error ??
        (config === null
          ? "Checking…"
          : config.enabled
            ? "On: switch on the repositories to watch. An issue comment made with this host's gh or glab account shows as @you (you or one of your agents posted it) and waits for your Send, as another agent's post does; an agent's own posts don't come back to it."
            : "Off: nothing is watched."));
  const repos: (PrFeedbackRepo | PrFeedbackRepoRef)[] = config?.enabled ? [...config.repos, ...config.suggested] : [];
  return (
    <>
      <Row label={name} description={description}>
        <Switch checked={config?.enabled === true} disabled={disabled} onCheckedChange={(on) => void save({ enabled: on }, "PR feedback")} label={`PR feedback on ${name}`} />
      </Row>
      {repos.map((r) => (
        <RepoRows key={`${r.forge ?? "github"}:${r.repo}`} repo={r} disabled={disabled} save={save} />
      ))}
      {config?.enabled && repos.length === 0 && <p className="py-2 text-xs text-mute-2">No agent on this host works in a GitHub or GitLab repository yet.</p>}
    </>
  );
}

function RepoRows({ repo, disabled, save }: { repo: PrFeedbackRepo | PrFeedbackRepoRef; disabled: boolean; save(patch: PrFeedbackConfigSetParams, what: string): Promise<void> }) {
  const set = "on" in repo ? repo : undefined;
  const ref = { repo: repo.repo, forge: repo.forge };
  const where = repo.forge === "gitlab" ? "merge requests" : "pull requests";
  return (
    <>
      <Row label={repo.repo} description={set?.on ? `Its agents' ${where} are watched.` : `Not watched.${repo.forge === "gitlab" ? " GitLab: merge request notes." : ""}`}>
        <Switch checked={set?.on === true} disabled={disabled} onCheckedChange={(on) => void save({ repo: { ...ref, on } }, repo.repo)} label={`Watch ${repo.repo}`} />
      </Row>
      {set?.on && (
        <Row
          label="Issue comments"
          description={
            set.issues
              ? "New comments on the issue an agent was started from, and edits of the ones it has, reach it too; for a day after it is done."
              : "Off: only its pull requests are watched."
          }
        >
          <Switch checked={set.issues} disabled={disabled} onCheckedChange={(on) => void save({ repo: { ...ref, issues: on } }, "issue comments")} label={`Issue comments in ${repo.repo}`} />
        </Row>
      )}
      {set?.on && (
        <Row
          label="Auto-send from collaborators and review bots"
          description={
            set.autoSend
              ? `Feedback from people with write access and the bots below goes to the agent by itself, ${set.maxRounds} round${set.maxRounds === 1 ? "" : "s"} per ${where.slice(0, -1)}${set.issues ? " or issue" : ""}; then the agent's card asks you. ${set.issues ? `Issue comments made with this host's ${repo.forge === "gitlab" ? "glab" : "gh"} account (yours or an agent's) and anyone else's feedback need your tap.` : "Anyone else's needs your tap."}`
              : "Off: every comment waits for your Send."
          }
        >
          <Switch checked={set.autoSend} disabled={disabled} onCheckedChange={(on) => void save({ repo: { ...ref, autoSend: on } }, "auto-send")} label={`Auto-send in ${repo.repo}`} />
        </Row>
      )}
      {set?.on && set.autoSend && (
        <>
          <Row label={set.issues ? "Rounds per pull request or issue" : "Rounds per pull request"} description="How often auto-send hands one pull request's (or issue's) feedback over before it waits for you.">
            <Select
              value={String(set.maxRounds)}
              disabled={disabled}
              options={ROUNDS}
              onValueChange={(v) => void save({ repo: { ...ref, maxRounds: Number(v) } }, "the rounds")}
              aria-label={`Auto-send rounds in ${repo.repo}`}
            />
          </Row>
          <Row label="Review bots" description="Bots auto-send takes, by their login (coderabbitai[bot]); other bots need your tap." wide>
            <CommitInput
              value={set.bots.join(", ")}
              aria-label={`Review bots of ${repo.repo}`}
              className="min-w-72"
              onCommit={(v) =>
                void save(
                  {
                    repo: {
                      ...ref,
                      bots: v
                        .split(/[,\s]+/)
                        .map((b) => b.trim())
                        .filter(Boolean),
                    },
                  },
                  "the bots",
                )
              }
            />
          </Row>
        </>
      )}
    </>
  );
}
