/**
 * Bash calls omp's shell engine traced (`BashView.script`, bridge ≥ 2.8.0): ci measures how much a
 * CI run writes to disk. Its history has a finished run with the values it read and its timings,
 * and a call shaped like one a user reported, whose `ssh host '<script>'` body omp 19.4 draws as a
 * nested script; its live turn opens mid-run on a second measurement, where two statements failed
 * and `sleep 30` executes. The rows are omp's own pseudo view of these commands (its tokens, ⟨…⟩
 * substitutions, idiom badges, effect glyphs, frames), as the bridge sends them.
 */
import type { ShellRow, ShellScript, ShellSegment } from "../gen";
import type { ScriptFrame, Step } from "./scripts";

const seg = (text: string, style?: string): ShellSegment => (style ? { text, style } : { text });
const row = (...segments: ShellSegment[]): ShellRow => ({ depth: 0, segments });
const ok = (r: ShellRow, extra: Partial<ShellRow> = {}): ShellRow => ({ ...r, state: "ok", ...extra });
/** A statement that failed: omp marks its span, the bridge keeps `fail` there. */
const failed = (r: ShellRow, extra: Partial<ShellRow>): ShellRow => ({ ...r, state: "fail", segments: r.segments.map((s) => ({ ...s, state: "fail" })), ...extra });
const running = (r: ShellRow): ShellRow => ({ ...r, state: "running", active: true, segments: r.segments.map((s) => ({ ...s, active: true })) });
const empty = (name: string) => [{ name, value: "" }];

// ------------------------------------------------------------------ host-wide writes (history)

const HOST_COMMAND = `# sectors written across every disk, 30 s apart
a=$(awk '{s+=$10} END{print s}' /proc/diskstats)
sleep 30
b=$(awk '{s+=$10} END{print s}' /proc/diskstats)
echo "written in 30 s: $(( (b - a) * 512 / 1048576 )) MiB"
docker ps --format '{{.Names}}' 2>/dev/null | sed 's/-[0-9a-f]\\{6,\\}$//' | sort | uniq -c | sort -nr | head -8`;

const HOST_ROWS: ShellRow[] = [
  row(seg("# sectors written across every disk, 30 s apart", "str uncompiled")),
  ok(row(seg('a = ⟨awk "{s+=$10} END{print s}" "/proc/diskstats"⟩', "var def")), { meta: "8ms", annotations: [{ name: "a", value: "13209833226" }] }),
  ok(row(seg("sleep", "cmd"), seg(" "), seg("30", "arg")), { meta: "30.00s" }),
  ok(row(seg('b = ⟨awk "{s+=$10} END{print s}" "/proc/diskstats"⟩', "var def")), { annotations: [{ name: "b", value: "13213904842" }] }),
  ok(row(seg("print(", "fn"), seg('f"written in 30 s: {trunc_div(((b - a) * 512), 1048576)} MiB"', "str"), seg(")", "op"))),
  ok(
    row(
      ...[seg("docker", "cmd"), seg(" "), seg("ps", "arg"), seg(" "), seg("--format", "arg"), seg(" "), seg("‹", "emb"), seg("{{", "op"), seg(".Names", "field"), seg("}}", "op"), seg("›", "emb")],
      seg(" 🔇 err", "redir badge badge-discard-err"),
      ...[seg(" → ", "op"), seg("sed", "cmd"), seg(" "), seg("s/-[0-9a-f]\\{6,\\}$//", "arg")],
      ...[seg(" → ", "op"), seg("sort", "cmd"), seg(" → ", "op"), seg("uniq", "cmd"), seg(" "), seg("-c", "arg")],
      ...[seg(" → ", "op"), seg("sort", "cmd"), seg(" "), seg("-nr", "arg"), seg(" ⇡ first 8", "badge")],
    ),
    { meta: "36ms" },
  ),
];

/** ci's history: the host-wide figure for a cold run, finished, with the values it read. */
export function hostWritesStep(): Step {
  return {
    t: "tool",
    spec: {
      tool: "bash",
      title: HOST_COMMAND.split("\n")[0] ?? "",
      intent: "Measuring host-wide disk writes during a cold run",
      args: { command: HOST_COMMAND, timeout: 90 },
      ms: 30_140,
      output: ["written in 30 s: 1988 MiB", "      6 gh-runner", "      2 buildkit", "      1 turbo-cache", "      1 registry-mirror"],
      view: { type: "bash", command: HOST_COMMAND, output: "", exitCode: 0, background: false, timedOut: false, timeoutS: 90, script: { rows: HOST_ROWS, traced: true } },
    },
  };
}

// ------------------------------------------------------------------ a remote script (history)

const REMOTE_COMMAND = `sleep 1; cd /tmp; umask 077; w=$(mktemp -d /dev/shm/x.XXXX); trap 'rm -rf "$w"' EXIT; for c in a b c; do printf '%s\\n' "$c"; done; ssh -o BatchMode=yes -o ConnectTimeout=2 root@127.0.0.9 'hostname
docker --version
for c in ci-1 ci-2; do printf "%s\\n" "$c"; done'`;

const remoteLoop = (...items: string[]): ShellSegment[] => [
  seg("for ", "kw"),
  seg("c", "var def"),
  seg(" in ", "kw"),
  seg("[", "op"),
  ...items.flatMap((s, i) => (i ? [seg(", ", "op"), seg(s, "str")] : [seg(s, "str")])),
];
const printC: ShellSegment[] = [seg("print(", "fn"), seg('"%s\\\\n"', "str"), seg(", ", "op"), seg('f"{c}"', "str"), seg(")", "op")];
const frame = (text: string, depth: number): ShellRow => ({ depth, segments: [seg(text, "frame")] });

/** omp 19.4.8's script of REMOTE_COMMAND once it ran (lab `svd`, the bridge's end frame verbatim). */
const REMOTE_ROWS: ShellRow[] = [
  ok(row(seg("sleep", "cmd"), seg(" "), seg("1", "arg")), { meta: "1.00s" }),
  ok(row(seg("cd", "cmd"), seg(" "), seg("/tmp", "arg"))),
  ok(row(seg("umask", "cmd"), seg(" "), seg("077", "arg"))),
  ok(row(seg('w = ⟨mktemp "-d" "/dev/shm/x.XXXX"⟩', "var def")), { annotations: [{ name: "w", value: "/dev/shm/x.iMiy" }] }),
  ok(row(seg("trap", "cmd"), seg(" "), seg('rm -rf "$w"', "arg"), seg(" "), seg("EXIT", "arg"))),
  {
    depth: 0,
    segments: [...remoteLoop('"a"', '"b"').map((s) => (s.style === "str" ? { ...s, state: "ok" as const } : s)), seg(", ", "op"), { text: "+1 more", style: "chip", tip: "a\nb\nc" }, seg("]", "op"), seg(":", "op")],
    meta: "↻ 3",
    annotations: [{ name: "c", value: "c" }],
  },
  { depth: 1, state: "ok", segments: printC },
  {
    depth: 0,
    state: "fail",
    segments: [{ text: "ssh", style: "cmd", state: "fail" }, ...[" ", "-o", " ", "BatchMode=yes", " ", "-o", " ", "ConnectTimeout=2", " ", "root@127.0.0.9", " "].map((t) => seg(t, t === " " ? undefined : "arg")), seg("⟦script ↓⟧", "chip emb")],
    effects: [{ kind: "network", glyph: "⇅", label: "ssh → remote (heuristic, not a safety guarantee)" }],
    meta: "exit 255 · 31ms",
  },
  frame("┌ remote/untraced: no per-command remote outcomes", 1),
  { depth: 1, segments: [seg("hostname", "cmd")] },
  { depth: 1, segments: [seg("docker", "cmd"), seg(" "), seg("--version", "arg")] },
  { depth: 1, segments: [...remoteLoop('"ci-1"', '"ci-2"'), seg("]", "op"), seg(":", "op")] },
  { depth: 2, segments: printC },
  frame("└", 1),
  frame("┌ read at runtime · not in the command text", 0),
  ok(row(seg("rm", "cmd"), seg(" "), seg("-rf", "arg"), seg(" "), seg('f"{w}"', "arg")), { effects: [{ kind: "destructive", glyph: "×", label: "rm -rf (heuristic, not a safety guarantee)" }] }),
  frame("└", 0),
];

/** ci's history: a remote check over ssh, its script argument drawn as omp's nested script. */
export function remoteScriptStep(): Step {
  return {
    t: "tool",
    spec: {
      tool: "bash",
      title: REMOTE_COMMAND.split("\n")[0] ?? "",
      intent: "Checking the runner host over ssh",
      args: { command: REMOTE_COMMAND, timeout: 60 },
      ms: 1_110,
      output: ["a", "b", "c", "ssh: connect to host 127.0.0.9 port 22: Connection refused"],
      exitCode: 255,
      error: "exit code 255",
      view: { type: "bash", command: REMOTE_COMMAND, output: "", exitCode: 255, background: false, timedOut: false, timeoutS: 60, script: { rows: REMOTE_ROWS, traced: true } },
    },
  };
}

// ------------------------------------------------------------------ the VM's LV only (live)

const LV_COMMAND = `# keep going on errors
d=$(readlink -f /dev/mapper/pve-vm--102--disk--0)
n=$(basename $d)
echo "LV -> $n"
a=$(awk -v n=$n '$3==n{print $10}' /proc/diskstats)
sleep 30
b=$(awk -v n=$n '$3==n{print $10}' /proc/diskstats)
echo "written to VM 102's LV in 30 s: $(( (b - a) * 512 / 1024 / 1024 )) MiB"
sudo dmsetup ls`;

const LV = {
  comment: row(seg("# keep going on errors", "str uncompiled")),
  d: row(seg('d = ⟨readlink "-f" "/dev/mapper/pve-vm--102--disk--0"⟩', "var def")),
  n: row(seg("n = ⟨basename d⟩", "var def")),
  echo: row(seg("print(", "fn"), seg('f"LV -> {n}"', "str"), seg(")", "op")),
  a: row(seg('a = ⟨awk "-v" f"n={n}" "$3==n{print $10}" "/proc/diskstats"⟩', "var def")),
  sleep: row(seg("sleep", "cmd"), seg(" "), seg("30", "arg")),
  b: row(seg('b = ⟨awk "-v" f"n={n}" "$3==n{print $10}" "/proc/diskstats"⟩', "var def")),
  total: row(seg("print(", "fn"), seg('f"written to VM 102\'s LV in 30 s: {trunc_div(trunc_div(((b - a) * 512), 1024), 1024)} MiB"', "str"), seg(")", "op")),
  ls: {
    ...row(seg("sudo", "cmd"), seg(" "), seg("dmsetup", "arg"), seg(" "), seg("ls", "arg")),
    effects: [{ kind: "privilege", glyph: "⇪", label: "sudo dmsetup ls (heuristic, not a safety guarantee)" }],
  },
};

const LV_DONE = [LV.comment, failed(LV.d, { meta: "exit 1", annotations: empty("d") }), failed(LV.n, { meta: "exit 1", annotations: empty("n") }), ok(LV.echo), ok(LV.a, { annotations: empty("a") })];

/** Before the trace: the command as omp's engine reads it, every statement pending. */
const LV_STATIC: ShellScript = { rows: Object.values(LV), executing: true, traced: false };
/** Four statements in (two failed: VM 102 has no LV here), `sleep 30` executing, the rest still ahead. */
const LV_SLEEPING: ShellScript = { rows: [...LV_DONE, running(LV.sleep), LV.b, LV.total, LV.ls], running: true, executing: true, traced: true };
const LV_FINISHED: ShellScript = { rows: [...LV_DONE, ok(LV.sleep, { meta: "30.00s" }), ok(LV.b, { annotations: empty("b") }), ok(LV.total), ok(LV.ls)], traced: true };

const LV_OUTPUT = [
  "basename: missing operand",
  "LV -> ",
  "written to VM 102's LV in 30 s: 0 MiB",
  "pve-data\t(252:5)",
  "pve-data_tdata\t(252:3)",
  "pve-data_tmeta\t(252:2)",
  "pve-root\t(252:1)",
  "pve-swap\t(252:0)",
  "pve-vm--101--disk--0\t(252:6)",
  "pve-vm--103--disk--0\t(252:7)",
  "pve-vm--104--disk--0\t(252:8)",
  "pve-vm--112--disk--0\t(252:9)",
  "pve-vm--112--disk--1\t(252:10)",
  "pve-vm--113--disk--0\t(252:11)",
];

const LV_FRAMES: ScriptFrame[] = [
  { at: 0, script: LV_STATIC, printed: 0 },
  { at: 350, script: LV_SLEEPING, printed: 2 },
  { at: 30_380, script: LV_FINISHED, printed: LV_OUTPUT.length },
];

/** ci's live turn opens on this, `sleep 30` executing (see `ciTurn`, resumed `LV_BACKDATE_MS` in). */
export function lvWritesStep(): Step {
  return {
    t: "tool",
    spec: {
      tool: "bash",
      title: LV_COMMAND.split("\n")[0] ?? "",
      intent: "Measuring writes on the VM 102 LV only",
      args: { command: LV_COMMAND, timeout: 90 },
      ms: 30_520,
      output: LV_OUTPUT,
      frames: LV_FRAMES,
      view: { type: "bash", command: LV_COMMAND, output: "", exitCode: 0, background: false, timedOut: false, timeoutS: 90, script: LV_FINISHED },
    },
  };
}

/** How far into `lvWritesStep` ci's live turn opens: inside its `sleep 30`, with most of it to go. */
export const LV_BACKDATE_MS = 4_000;
