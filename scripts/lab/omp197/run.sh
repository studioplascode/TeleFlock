#!/usr/bin/env bash
# omp 19.7.0 lab (bridge 2.10.0): real omp with the working tree's bridge and picker.ts against the
# fake hostd (host/teleflock-bridge/probe.ts) and the composer lab's mock provider, omp's TUI in a
# lab-own tmux server; drive.ts checks hello, the live feed, precise mode and the searchable picker.
# Evidence in the lab dir: frames.jsonl, probe.log, drive.log, pick.json, pane-*.txt.
# Usage: scripts/lab/omp197/run.sh <lab>   (lab names start with o97-; stop with scripts/lab/stop <lab>)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
lab="${1:?lab name}"
[[ "$lab" =~ ^o97-[a-z0-9-]+$ ]] || { echo "run: lab names start with o97-" >&2; exit 64; }
root="/tmp/tf-lab-$lab"
port="${MOCK_PORT:-18897}"
"$run" "$lab" -- true
mkdir -p "$root/logs" "$root/work" "$root/probe"
sed "s/18853/$port/g" "$here/../composer/models.yml" >"$root/omp-agent/models.yml"
cp "$here/../composer/config.yml" "$root/omp-agent/"
(cd "$root/work" && git init -q 2>/dev/null || true)
bridge="$repo/host/teleflock-bridge/teleflock-bridge.ts"
fifo="$root/probe.fifo"
rm -f "$fifo" "$root/frames.jsonl" "$root/pick.json" && mkfifo "$fifo"
setsid nohup "$run" "$lab" -- sleep 100000 >"$fifo" 2>/dev/null </dev/null &
setsid nohup "$run" "$lab" -- env "MOCK_PORT=$port" "MOCK_LOG=$root/logs/mock.log" bun "$here/../composer/mock.ts" >"$root/logs/mock.out" 2>&1 </dev/null &
TF_LAB_CWD="$repo" setsid nohup "$run" "$lab" -- bun host/teleflock-bridge/probe.ts "$root/probe" --out "$root/frames.jsonl" --subscribe <"$fifo" >"$root/probe.log" 2>&1 &
sleep 1.5
TF_LAB_CWD="$root/work" "$run" "$lab" -- env TMUX_TMPDIR="$root/run" tmux -L o97 -f /dev/null new-session -d -s o97 -x 160 -y 48 \
  "TF_BRIDGE_SOCK=$root/probe/bridge.sock TF_PICK_OUT=$root/pick.json omp --model mock/lab-1 -e $bridge -e $here/picker.ts"
bun "$here/drive.ts" "$lab" 2>&1 | tee "$root/drive.log"
echo "lab $lab done; evidence in $root (stop with scripts/lab/stop $lab)"
