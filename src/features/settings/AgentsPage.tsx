import { DecideForMeRow } from "@/features/autoAnswer/HostDefaults";
import { RadarRows } from "@/features/radar/IgnoreSettings";
import { RefusalFallbackRow } from "@/features/refusal/RefusalSettings";
import { SuggestedRepliesRow } from "@/features/replies/RepliesSetting";
import { AgentToolsSection } from "./AgentTools";
import { AutoResumeRows } from "./AutoResume";
import { FreshOmpRow } from "./FreshOmp";
import { hostHas, useHostScope } from "./host";
import { More, Section } from "./parts";

/** Settings → Agents, on a host: what its agents may do, and what happens when they ask, stop or fall behind. */
export function AgentsPage() {
  const host = useHostScope();
  return (
    <>
      <AgentToolsSection />
      <Section title="When an agent asks you" settings={["decideForMe", "suggestedReplies"]}>
        <DecideForMeRow />
        <SuggestedRepliesRow />
      </Section>
      <Section title="Keeping agents going" settings={["limitResume", "bringBack", "freshOmp", "refusalFallback"]}>
        <AutoResumeRows />
        <FreshOmpRow />
        <RefusalFallbackRow />
      </Section>
      {hostHas("radarFiles", host) && (
        <More settings={["radarFiles"]}>
          <RadarRows />
        </More>
      )}
    </>
  );
}
