import { RotateCcw } from "lucide-react";
import { core, usePrefs } from "@/core";
import { Button, Switch, toast } from "@/design";
import { useAppInfo } from "@/features/hosts/appInfo";
import { resetFirstUses } from "@/features/shell/hints";
import { Row, Section, SettingRow } from "./parts";
import { UpdateRows } from "./Updates";

/** Settings → Updates and help: new versions, what changed, the hints, and what this copy is. */
export function UpdatesPage() {
  const info = useAppInfo();
  const { hints, setHints } = usePrefs();
  return (
    <>
      <Section title="Updates">
        <UpdateRows />
      </Section>
      <Section title="Help">
        <SettingRow id="hints" help={<p>Each hint goes away by itself once you have seen it a few times or used what it explains.</p>}>
          <Button
            size="sm"
            variant="ghost"
            icon={<RotateCcw />}
            disabled={!hints}
            onClick={() => {
              resetFirstUses();
              toast({ title: "Hints will show again", status: "done" });
            }}
          >
            Show them again
          </Button>
          <Switch checked={hints} onCheckedChange={setHints} label="Show hints" />
        </SettingRow>
      </Section>
      <Section title="About">
        <SettingRow id="about" label="TeleFlock" about={info ? `${info.platform} · data in ${info.dataDir}` : "…"}>
          <span className="font-mono text-sm text-ink-2">{info ? `v${info.version}` : ""}</span>
        </SettingRow>
        <Row label="Host service" about="tf-hostd, which this app puts on each host it connects to.">
          <span className="font-mono text-sm text-ink-2">{info ? `v${info.hostdVersion}` : ""}</span>
        </Row>
        <Row label="Connected through" about="How this window reaches TeleFlock's core.">
          <span className="font-mono text-sm text-ink-2">{core.backend}</span>
        </Row>
      </Section>
    </>
  );
}
