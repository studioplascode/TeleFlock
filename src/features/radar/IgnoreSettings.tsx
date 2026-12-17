import { Radar } from "lucide-react";
import { useEffect, useState } from "react";
import { core, useCore, useHostIds, useHosts } from "@/core";
import type { RadarInfo, RadarSettingsParams } from "@/core/gen";
import { Button, Textarea, toast } from "@/design";
import { Row, Section } from "@/features/settings/parts";
import { describeError } from "@/features/workspace/shared/errors";

/*
 * Settings → Collision radar: per host, what its radar leaves out (gitignore-style patterns, one per
 * line; TeleFlock's default list leaves out lockfiles and generated files) and the pairs ignored there.
 * Saved on the host (`radar.settings`), so every device sees the same list.
 */

/** The patterns typed in the box, one per line, blank lines left out. */
export function patternsOf(text: string): string[] {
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

function HostRows({ hostId }: { hostId: string }) {
  const name = useHosts((h) => h.profiles.find((p) => p.id === hostId)?.name ?? hostId);
  const online = useHosts((h) => h.status[hostId]?.phase === "online");
  const radar: RadarInfo | undefined = useCore((s) => s.hosts[hostId]?.state.info.radar);
  const published = radar?.ignore.join("\n") ?? "";
  const [text, setText] = useState(published);
  const [busy, setBusy] = useState(false);
  // a save from another device (or this one) lands in HostInfo: the box follows it while untouched
  const [base, setBase] = useState(published);
  useEffect(() => {
    if (published === base) return;
    setText((t) => (t === base ? published : t));
    setBase(published);
  }, [published, base]);
  if (!radar) {
    return <Row label={name} description={online ? "Update TeleFlock on this host to use the collision radar." : "Connect the host to change it."}>{null}</Row>;
  }
  const dirty = patternsOf(text).join("\n") !== radar.ignore.join("\n");
  const run = async (params: RadarSettingsParams, done: string) => {
    setBusy(true);
    await save(hostId, params, done);
    setBusy(false);
  };
  return (
    <>
      <Row
        label={name}
        description={`${radar.ignoreDefault ? "TeleFlock's list" : "Your list"}: what the radar leaves out of every worktree on ${name}. One pattern per line, as in .gitignore: *.lock, dist/, /docs/gen/**, !keep.lock.`}
        htmlFor={`tf-radar-ignore-${hostId}`}
        wide
      >
        <div className="flex w-full flex-col gap-1.5">
          <Textarea
            id={`tf-radar-ignore-${hostId}`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!online || busy}
            spellCheck={false}
            rows={5}
            maxHeight={220}
            className="font-mono text-xs"
          />
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="primary" disabled={!online || busy || !dirty} onClick={() => void run({ ignore: patternsOf(text) }, `Saved the ignore list on ${name}`)}>
              Save
            </Button>
            <Button size="sm" disabled={!online || busy || radar.ignoreDefault} onClick={() => void run({ defaultIgnore: true }, `${name} uses TeleFlock's list again`)}>
              TeleFlock's list
            </Button>
          </div>
        </div>
      </Row>
      {radar.ignored.length > 0 && (
        <Row label="Ignored pairs" description={`${radar.ignored.length} pair${radar.ignored.length === 1 ? "" : "s"} of worktrees you told the radar to ignore on ${name}.`}>
          <Button size="sm" disabled={!online || busy} onClick={() => void run({ clearIgnored: true }, "Ignored pairs show again")}>
            Show them again
          </Button>
        </Row>
      )}
    </>
  );
}

export function RadarSettings({ index }: { index: number }) {
  const ids = useHostIds();
  return (
    <Section
      index={index}
      icon={<Radar />}
      title="Collision radar"
      description="Running and Review agents whose worktrees change the same files (≈) or the same lines (⚠) get a chip on their cards. Each host leaves these files out of its comparisons."
    >
      {ids.length === 0 ? <p className="py-2 text-sm text-mute-2">No hosts yet.</p> : ids.map((id) => <HostRows key={id} hostId={id} />)}
    </Section>
  );
}
