import type { ThinkingLevel } from "@/core/gen";
import { usePrefs, useSettings } from "@/core";
import { Select, Switch } from "@/design";
import { providerName } from "@/features/accounts/providers";
import { Term } from "@/features/shell/Term";
import { Ticks } from "@/features/shell/Ticks";
import { ModelPresets } from "./ModelPresets";
import { saveSettings, Section, SettingRow, THINKING, useModels } from "./parts";
import { Templates } from "./Templates";

const NONE = "__none";

/** Settings → New agents: what agents started from TeleFlock begin with, their names, and what Mark done does to them. */
export function NewAgentsPage() {
  const model = useSettings((s) => s.defaultModel);
  const thinking = useSettings((s) => s.defaultThinking);
  const plan = useSettings((s) => s.defaultPlan);
  const closeDone = useSettings((s) => s.closeDone);
  const { aiNaming, setAiNaming } = usePrefs();
  const models = useModels();
  const options = [
    { value: NONE, label: "Host default", hint: "Whatever omp is configured to use" },
    ...models.map((m) => ({ value: `${m.provider}/${m.id}`, label: m.label ?? m.id, hint: providerName(m.provider) })),
  ];
  if (model && !models.some((m) => `${m.provider}/${m.id}` === model)) options.push({ value: model, label: model, hint: "saved" });
  return (
    <>
      <Section title="They start with">
        <SettingRow id="defaultModel" htmlFor="tf-default-model" wide>
          <Select id="tf-default-model" className="w-60" value={model ?? NONE} onValueChange={(v) => saveSettings({ defaultModel: v === NONE ? undefined : v })} options={options} />
        </SettingRow>
        <SettingRow id="defaultThinking" htmlFor="tf-default-thinking" wide>
          <Select
            id="tf-default-thinking"
            className="w-40"
            value={thinking ?? NONE}
            onValueChange={(v) => saveSettings({ defaultThinking: v === NONE ? undefined : (v as ThinkingLevel) })}
            options={[{ value: NONE, label: "Model default" }, ...THINKING.map((t) => ({ value: t, label: t }))]}
          />
        </SettingRow>
        <SettingRow id="planMode">
          <Switch checked={plan} onCheckedChange={(defaultPlan) => saveSettings({ defaultPlan })} label="Start in plan mode" />
        </SettingRow>
        <SettingRow
          id="aiNaming"
          help={
            <p>
              omp's <Term id="tinyModel">tiny model</Term> on each host suggests names for branches, agents and titles, and drafts commit and pull request messages. You can always change them. Off: names come from your own
              words.
            </p>
          }
        >
          <Switch checked={aiNaming} onCheckedChange={setAiNaming} label="AI naming" />
        </SettingRow>
      </Section>
      <Section title="When they are done">
        <SettingRow
          id="closeDone"
          help={
            <p>
              <Ticks text="A done agent's pane closes, and its worktree workspace when nothing else runs there. The conversation stays: Resume or a message brings it back with `omp --resume`." />
            </p>
          }
        >
          <Switch checked={closeDone} onCheckedChange={(on) => saveSettings({ closeDone: on })} label="Mark done closes the pane" />
        </SettingRow>
      </Section>
      <Templates />
      <ModelPresets />
    </>
  );
}
