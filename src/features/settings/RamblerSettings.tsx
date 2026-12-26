import { SegmentedControl, Switch } from "@/design";
import { type RamblerRole, usePrefs } from "@/core";
import { Term } from "@/features/shell/Term";
import { SettingRow } from "./parts";

const ROLES: { value: RamblerRole; label: string; note: string }[] = [
  { value: "tiny", label: "Tiny", note: "The fastest." },
  { value: "smol", label: "Smol", note: "A little slower, a little smarter." },
  { value: "default", label: "Default", note: "Your main model: the most careful, the slowest." },
];

/** Rambler's rows for Settings → Dictation: the switch (off by default) and the omp model role that rewrites the dictation. */
export function RamblerRows() {
  const { rambler, ramblerRole, setRambler, setRamblerRole } = usePrefs();
  return (
    <>
      <SettingRow
        id="rambler"
        help={
          <>
            <p>When you stop dictating, it drops the filler and false starts, applies your corrections and keeps your language. The prompt then fills the box, with “Use raw transcript” and Undo.</p>
            <p>
              To know which word you meant and what “the second one” is, it is told the newest messages, the question that waits with its options, what the box holds already and your project's names; in Dispatch, what the repository is and who works on what in it.
            </p>
            <p>All of it goes with what you said to that host's omp and its model provider, a secret by its name alone.</p>
          </>
        }
      >
        <Switch checked={rambler} onCheckedChange={setRambler} label="Rambler" />
      </SettingRow>
      <SettingRow
        id="ramblerModel"
        about={ROLES.find((r) => r.value === ramblerRole)?.note}
        help={
          <>
            <p>
              One of omp's <Term id="tinyModel">model roles</Term>, with the model and thinking level omp has for it on the host. A role the host does not have falls back to smol, then to your words as dictated.
            </p>
            <p>Rambler waits as long as the model works; you can take your words as dictated at any moment.</p>
          </>
        }
        wide
      >
        <SegmentedControl<RamblerRole>
          size="sm"
          value={ramblerRole}
          onValueChange={setRamblerRole}
          aria-label="Rambler's model"
          options={ROLES.map((r) => ({ value: r.value, label: r.label, disabled: !rambler }))}
        />
      </SettingRow>
    </>
  );
}
