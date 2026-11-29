#!/usr/bin/env bash
# Shell visualization lab (bridge 2.8.0 `caps.shellViz`): real omp with the working tree's bridge
# against the fake hostd (host/teleflock-bridge/probe.ts) and a mock Anthropic provider (mock.ts),
# omp's TUI in a lab-own tmux server. Runs the checks and leaves the evidence in the lab dir:
#   frames.jsonl     every frame the bridge sent        probe.log   the probe's summary lines
#   present-in.json  the saved trace(s) of the bash call  present-out.json  the present mode's answer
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
start() { local log="$1"; shift; setsid nohup "$run" "$lab" -- "$@" >"$log" 2>&1 </dev/null & }
setsid nohup "$run" "$lab" -- sleep 100000 >"$fifo" 2>/dev/null </dev/null &
start "$root/logs/mock.out" env "MOCK_LOG=$root/logs/mock.log" bun "$here/mock.ts"
TF_LAB_CWD="$repo" setsid nohup "$run" "$lab" -- bun host/teleflock-bridge/probe.ts "$root/probe" --out "$root/frames.jsonl" --subscribe <"$fifo" >"$root/probe.log" 2>&1 &
sleep 1.5
TF_LAB_CWD="$root/work" "$run" "$lab" -- env TMUX_TMPDIR="$root/run" tmux -L svd -f /dev/null new-session -d -x 180 -y 50 \
  "TF_BRIDGE_SOCK=$root/probe/bridge.sock omp --model mock/lab-1 -e $bridge"
say() { printf '%s\n' "$*" >"$fifo"; }
wait_for() { for _ in $(seq 1 "$2"); do grep -q "$1" "$root/probe.log" && return 0; sleep 0.5; done; echo "run: no '$1' in probe.log" >&2; return 1; }
wait_for "< hello" 60
wait_for "resync" 20
say 'prompt {"text":"SVZ-RUN please"}'
wait_for "event agent_end" 60
say 'context {}'
wait_for '"source":"omp"' 20 || true
say 'prompt {"text":"SVZ-FORM please"}'
wait_for "ui-request .* select" 60
sleep 0.5; say 'answer Blue'
sleep 1; say 'answer Large'
wait_for "SVZ-LAB form done\|agent_end (.*\n.*){2}" 30 || true
sleep 3
# The saved trace of the bash call (omp's session file), presented by the bridge and by the present mode.
file="$(ls -t "$root"/omp-agent/sessions/*/*.jsonl | head -1)"
python3 - "$file" "$root/present-in.json" <<'PY'
import json, sys
traces = [json.loads(l)["message"]["details"]["trace"] for l in open(sys.argv[1]) if '"toolResult"' in l and '"trace"' in l]
json.dump({"traces": traces[:1]}, open(sys.argv[2], "w"))
PY
say "shellPresent $(cat "$root/present-in.json")"
wait_for "< res .* ok {\"scripts\"" 30
cp "$root/present-in.json" "$root/present-in.keep.json"
TF_LAB_CWD="$root/work" "$run" "$lab" -- env TF_OMP_SHELLVIZ_IN="$root/present-in.json" TF_OMP_SHELLVIZ_OUT="$root/present-out.json" \
  omp --mode rpc --no-session --no-skills --no-rules --no-lsp --no-extensions -e "$bridge" </dev/null >"$root/logs/present.log" 2>&1 || true
ls -la "$root/present-out.json" "$root/present-in.json" 2>&1 | sed 's/^/run: /'
echo "lab $lab done; omp logs: $root/home/.omp/logs"
