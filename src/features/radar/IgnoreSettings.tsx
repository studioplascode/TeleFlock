import { useEffect, useState } from "react";
import { core, useCore } from "@/core";
import type { RadarInfo, RadarSettingsParams } from "@/core/gen";
import { Button, Textarea, toast } from "@/design";
import { useHostScope } from "@/features/settings/host";
import { Row, SettingRow, Unknown } from "@/features/settings/parts";
import { describeError } from "@/features/workspace/shared/errors";

/*
 * Settings → Agents → Collision radar, on a host: what its radar leaves out (gitignore-style patterns, one per
 * line; TeleFlock's default list leaves out lockfiles and generated files) and the pairs ignored there.
 * Saved on the host (`radar.settings`), so every device sees the same list.
 */

/** The patterns typed in the box, one per line, blank lines left out. */
function patternsOf(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

async function save(hostId: string, params: RadarSettingsParams, done: string): Promise<boolean> {
  try {
    await core.host(hostId).call("radar.settings", params);
    toast({ title: done, status: "done", duration: 2600 });
    return true;
  } catch (e) {
    const d = describeError(e);
    toast({ title: "Couldn't save the radar's settings", description: d.hint ? `${d.title} — ${d.hint}` : d.title, status: "error" });
    return false;
  }
}

export function RadarRows() {
  const { id, name } = useHostScope();
  const radar = useCore((s) => s.hosts[id]?.state.info.radar);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (params: RadarSettingsParams, done: string) => {
    setBusy(true);
    await save(id, params, done);
    setBusy(false);
  };
  const pairs = radar?.ignored.length ?? 0;
  return (
    <>
      <SettingRow
        id="radarFiles"
        about={radar && !radar.ignoreDefault ? `It leaves out your own list of files: ${radar.ignore.length} ${radar.ignore.length === 1 ? "pattern" : "patterns"}.` : undefined}
        help={
          <>
            <p>Agents whose worktrees change the same files (≈) or the same lines (⚠) get a chip on their cards.</p>
            <p>Lockfiles and generated files are left out, or your own list: one pattern per line, as in .gitignore, for example *.lock, dist/, /docs/gen/** or !keep.lock.</p>
          </>
        }
        below={radar && open && <IgnoreList hostName={name} radar={radar} busy={busy} run={run} />}
      >
        {radar ? (
          <Button size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? "Hide the list" : "Edit the list"}
          </Button>
        ) : (
          <Unknown className="h-8 w-24 rounded-sm" />
        )}
      </SettingRow>
      {pairs > 0 && (
        <Row label="Ignored pairs" about={`${pairs} ${pairs === 1 ? "pair" : "pairs"} of worktrees you told the radar to ignore.`}>
          <Button size="sm" disabled={busy} onClick={() => void run({ clearIgnored: true }, "Ignored pairs show again")}>
            Show them again
          </Button>
        </Row>
      )}
    </>
  );
}

function IgnoreList({ hostName, radar, busy, run }: { hostName: string; radar: RadarInfo; busy: boolean; run(params: RadarSettingsParams, done: string): Promise<void> }) {
  const published = radar.ignore.join("\n");
  const [text, setText] = useState(published);
  // a save from another device (or this one) lands in HostInfo: the box follows it while untouched
  const [base, setBase] = useState(published);
  useEffect(() => {
    if (published === base) return;
    setText((t) => (t === base ? published : t));
    setBase(published);
  }, [published, base]);
  const dirty = patternsOf(text).join("\n") !== published;
  return (
    <div className="flex w-full flex-col gap-2">
      <Textarea value={text} onChange={(e) => setText(e.target.value)} disabled={busy} aria-label="Files the collision radar leaves out, one pattern per line" spellCheck={false} rows={5} maxHeight={260} className="font-mono text-xs" />
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="primary" disabled={busy || !dirty} onClick={() => void run({ ignore: patternsOf(text) }, `Saved the list on ${hostName}`)}>
          Save
        </Button>
        <Button size="sm" disabled={busy || radar.ignoreDefault} onClick={() => void run({ defaultIgnore: true }, `${hostName} uses TeleFlock's list again`)}>
          Use TeleFlock's list
        </Button>
      </div>
    </div>
  );
}
