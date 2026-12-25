import { Section, SettingRow } from "@/features/settings/parts";
import { RecordingDialogs } from "./RecordingDialogs";
import { RecordingsList } from "./RecordingsList";
import { openReview } from "./store";

/** Settings → Browser → Recordings: the browser recordings kept on this device, to review, send or delete. */
export function RecordingsSection() {
  return (
    <Section>
      <SettingRow id="recordings" help={<p>Video, what you said, what you did and what failed on the page.</p>} below={<RecordingsList onOpen={openReview} />} />
      <RecordingDialogs />
    </Section>
  );
}
