import { core, useCore } from "@/core";
import { useChange, useHostScope } from "@/features/settings/host";
import { HostSwitch, SettingRow } from "@/features/settings/parts";

/** Settings → Agents: suggested replies and follow-ups, on or off on the host (`host.repliesSet`; they run there, with no app open). */
export function SuggestedRepliesRow() {
  const { id } = useHostScope();
  const { shown, change } = useChange(
    useCore((s) => s.hosts[id]?.state.info.replies?.enabled),
    "suggested replies",
  );
  return (
    <SettingRow
      id="suggestedReplies"
      help={
        <>
          <p>The host's tiny model writes them, above the composer and on the agent's card, only for turns that ask something.</p>
          <p>What the agent left for later becomes follow-ups you can send with a tap.</p>
        </>
      }
    >
      <HostSwitch on={shown} onChange={(enabled) => change(enabled, () => core.host(id).call("host.repliesSet", { enabled }))} label="Suggested replies" />
    </SettingRow>
  );
}
