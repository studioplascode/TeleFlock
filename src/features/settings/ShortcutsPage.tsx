import { useUi } from "@/core";
import { Button, Kbd } from "@/design";
import { QuickCaptureSettings } from "@/features/capture/QuickCaptureSettings";
import { Section, SettingRow } from "./parts";

/** Settings → Shortcuts (computers): the system-wide one for Quick capture, and the list of all the others. */
export function ShortcutsPage() {
  const openDialog = useUi((s) => s.openDialog);
  return (
    <>
      <QuickCaptureSettings />
      <Section title="In TeleFlock">
        <SettingRow
          id="keyboardShortcuts"
          about={
            <>
              Every key TeleFlock knows. Press <Kbd>?</Kbd> anywhere for the same list.
            </>
          }
        >
          <Button size="sm" variant="secondary" onClick={() => openDialog({ kind: "shortcuts" })}>
            Show
          </Button>
        </SettingRow>
      </Section>
    </>
  );
}
