#!/usr/bin/env bash
# Shell visualization lab (bridge ≥ 2.8.0 `caps.shellViz`): real omp with the working tree's bridge
# against the fake hostd (host/teleflock-bridge/probe.ts) and a mock Anthropic provider (mock.ts),
# omp's TUI in a lab-own tmux server, every process in one network namespace with nothing but
# loopback. Runs the checks and leaves the evidence in the lab dir:
#   frames.jsonl     every frame the bridge sent        probe.log   the probe's summary lines
#   present-in.keep.json  the saved traces of the bash calls (the present mode deletes present-in.json)
#   present-out.json      the present mode's answer, checked: one script per trace
#   omp-pane.txt     omp's own TUI after the SVZ-SSH call (omp-pane.ansi: with its colours)
# Usage: scripts/lab/shellviz/run.sh <lab>   (lab names start with svd-; stop with scripts/lab/stop <lab>)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
lab="${1:?lab name}"
[[ "$lab" =~ ^svd-[a-z0-9-]+$ ]] || { echo "run: lab names start with svd-" >&2; exit 64; }
root="/tmp/tf-lab-$lab"
"$run" "$lab" -- true
mkdir -p "$root/logs" "$root/work" "$root/probe"
cp "$here/models.yml" "$here/config.yml" "$root/omp-agent/"
(cd "$root/work" && git init -q 2>/dev/null || true)
bridge="$repo/host/teleflock-bridge/teleflock-bridge.ts"
fifo="$root/probe.fifo"
rm -f "$fifo" && mkfifo "$fifo"
# The network namespace (as setup-hostd.sh): the SVZ-SSH call's ssh to 127.0.0.9 reaches nothing.
setsid nohup "$run" "$lab" -- unshare -n sleep infinity >/dev/null 2>&1 </dev/null &
pid=$!
for _ in $(seq 1 100); do [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = sleep ] && [ "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/self/ns/net)" ] && break; sleep 0.1; done
[ "$(readlink "/proc/$pid/ns/net")" != "$(readlink /proc/self/ns/net)" ] || { echo "run: the lab's network namespace did not come up" >&2; exit 1; }
ns="/proc/$pid/ns/net"
nsenter --net="$ns" ip link set lo up
start() { local log="$1"; shift; setsid nohup "$run" "$lab" -- nsenter --net="$ns" "$@" >"$log" 2>&1 </dev/null & }
setsid nohup "$run" "$lab" -- sleep 100000 >"$fifo" 2>/dev/null </dev/null &
start "$root/logs/mock.out" env "MOCK_LOG=$root/logs/mock.log" bun "$here/mock.ts"
TF_LAB_CWD="$repo" setsid nohup "$run" "$lab" -- nsenter --net="$ns" bun host/teleflock-bridge/probe.ts "$root/probe" --out "$root/frames.jsonl" --subscribe <"$fifo" >"$root/probe.log" 2>&1 &
sleep 1.5
tmux_() { TF_LAB_CWD="$root/work" "$run" "$lab" -- nsenter --net="$ns" env TMUX_TMPDIR="$root/run" tmux -L svd "$@"; }
tmux_ -f /dev/null new-session -d -x 180 -y 50 "TF_BRIDGE_SOCK=$root/probe/bridge.sock omp --model mock/lab-1 -e $bridge"
say() { printf '%s\n' "$*" >"$fifo"; }
wait_for() { for _ in $(seq 1 "$2"); do grep -q "$1" "$root/probe.log" && return 0; sleep 0.5; done; echo "run: no '$1' in probe.log" >&2; return 1; }
# The n-th line in the mock's log matching $1 (each turn's end is one).
wait_mock() { for _ in $(seq 1 "$3"); do [ "$(grep -c "$1" "$root/logs/mock.log" 2>/dev/null || true)" -ge "$2" ] && return 0; sleep 0.5; done; echo "run: no '$1' ×$2 in mock.log" >&2; return 1; }
wait_for "< hello" 60
wait_for "resync" 20
say 'prompt {"text":"SVZ-RUN please"}'
wait_mock " → run-done" 1 60
wait_for "event agent_end" 60
say 'context {}'
wait_for '"source":"omp"' 20 || true
say 'prompt {"text":"SVZ-FORM please"}'
wait_for "ui-request .* select" 60
sleep 0.5; say 'answer Blue'
sleep 1; say 'answer Large'
wait_mock " → form-done" 1 30 || true
sleep 2
say 'prompt {"text":"SVZ-SSH please"}'
wait_mock " → ssh-done" 1 60
sleep 3
# omp's own render of the SVZ-SSH call, to compare with TeleFlock's rows.
tmux_ capture-pane -p -J -S -400 >"$root/omp-pane.txt"
tmux_ capture-pane -p -J -e -S -400 >"$root/omp-pane.ansi"
# The saved traces of the bash calls (omp's session file), presented by the bridge and by the present mode.
file="$(ls -t "$root"/omp-agent/sessions/*/*.jsonl | head -1)"
python3 - "$file" "$root/present-in.json" <<'PY'
import json, sys
traces = [json.loads(l)["message"]["details"]["trace"] for l in open(sys.argv[1]) if '"toolResult"' in l and '"trace"' in l]
json.dump({"traces": traces}, open(sys.argv[2], "w"))
PY
say "shellPresent $(cat "$root/present-in.json")"
wait_for "< res .* ok {\"scripts\"" 30
cp "$root/present-in.json" "$root/present-in.keep.json"
TF_LAB_CWD="$root/work" "$run" "$lab" -- nsenter --net="$ns" env TF_OMP_SHELLVIZ_IN="$root/present-in.json" TF_OMP_SHELLVIZ_OUT="$root/present-out.json" \
  omp --mode rpc --no-session --no-skills --no-rules --no-lsp --no-extensions -e "$bridge" </dev/null >"$root/logs/present.log" 2>&1 || true
# The present mode answers one script per trace and deletes its input at once (bridge README "Present mode").
python3 - "$root/present-in.keep.json" "$root/present-out.json" <<'PY' || { echo "run: the present mode's answer is wrong (see $root/logs/present.log)" >&2; exit 1; }
import json, sys
traces = json.load(open(sys.argv[1]))["traces"]
out = json.load(open(sys.argv[2]))
assert len(out["scripts"]) == len(traces) and all(s and s["rows"] for s in out["scripts"]), out
print(f"run: present mode: {len(traces)} trace(s) in, {len(out['scripts'])} script(s) out (bridge {out['bridgeVersion']}, omp {out['ompVersion']})")
PY
[ ! -e "$root/present-in.json" ] || { echo "run: the present mode left its input $root/present-in.json" >&2; exit 1; }
echo "lab $lab done; omp logs: $root/home/.omp/logs"
