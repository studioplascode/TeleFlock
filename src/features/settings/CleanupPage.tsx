import { IdleShellRows } from "./IdleShells";
import { OpenRow, Section } from "./parts";

/** Settings → Cleanup, on a host: what it tidies up by itself, and the page where the rest is deleted by hand. */
export function CleanupPage() {
  return (
    <>
      <Section title="Idle shells" settings={["idleShells"]}>
        <IdleShellRows />
      </Section>
      <Section title="By hand">
        <OpenRow id="worktrees" />
      </Section>
    </>
  );
}
