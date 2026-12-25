import { useEffect, useState } from "react";
import type { AutoAnswer } from "@/core/gen";
import { Button } from "@/design";
import { useHostScope } from "@/features/settings/host";
import { SettingRow, Unknown } from "@/features/settings/parts";
import { setHostAutoAnswer, useAutoAnswerPending } from "./actions";
import { policySummary, samePolicy } from "./format";
import { useHostAutoAnswer } from "./hooks";
import { PolicyEditor, QUALIFIES_NOTE } from "./PolicyEditor";

/**
 * Settings → Agents → Decide for me: the host's default (`host.autoAnswerSet`, `HostInfo.autoAnswer`) for
 * agents without their own policy. Edits wait for Save: a shorter wait applies to the questions
 * already waiting, so a half-typed number must never reach the host.
 */
export function DecideForMeRow() {
  const { id: hostId } = useHostScope();
  const current = useHostAutoAnswer(hostId);
  const pending = useAutoAnswerPending(`host:${hostId}`);
  // unsaved edits; dropped once the host publishes the same policy (after Save, or from another device)
  const [draft, setDraft] = useState<{ hostId: string; policy: AutoAnswer } | undefined>();
  useEffect(() => {
    setDraft((d) => (d && (d.hostId !== hostId || samePolicy(d.policy, current)) ? undefined : d));
  }, [current, hostId]);
  const edited = draft?.hostId === hostId && !samePolicy(draft.policy, current) ? draft.policy : undefined;
  return (
    <SettingRow
      id="decideForMe"
      about={current?.enabled ? `The ★ recommended option is picked ${policySummary(current)}.` : undefined}
      help={
        <>
          <p>{QUALIFIES_NOTE}</p>
          <p>An agent's own setting (Agent options, or Decide for me… in its menu) comes first.</p>
        </>
      }
      below={
        current && (
          <div className="flex flex-col gap-3">
            <PolicyEditor value={edited ?? current} onChange={(policy) => policy && setDraft({ hostId, policy })} disabled={pending} />
            {edited && (
              <div className="flex gap-2">
                <Button size="sm" variant="primary" loading={pending} onClick={() => void setHostAutoAnswer(hostId, edited)}>
                  Save
                </Button>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => setDraft(undefined)}>
                  Undo
                </Button>
              </div>
            )}
          </div>
        )
      }
    >
      {!current && <Unknown />}
    </SettingRow>
  );
}
