#!/usr/bin/env bash
# Composer lab (bridge 2.8.0 on omp ≥ 19.2: the TUI operations through omp's composer): real omp
# with the working tree's bridge against the fake hostd (host/teleflock-bridge/probe.ts) and a mock
# Anthropic provider (mock.ts), omp's TUI in a lab-own tmux server; drive.ts runs the operations and
# checks them. Evidence in the lab dir: frames.jsonl (every frame the bridge sent), probe.log,
# drive.log (the checks), pane-*.txt (the TUI's screen).
# Usage: scripts/lab/composer/run.sh <lab>   (lab names start with bcx-; stop with scripts/lab/stop <lab>)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
lab="${1:?lab name}"
[[ "$lab" =~ ^bcx-[a-z0-9-]+$ ]] || { echo "run: lab names start with bcx-" >&2; exit 64; }
root="/tmp/tf-lab-$lab"
"$run" "$lab" -- true
mkdir -p "$root/logs" "$root/work" "$root/probe"
cp "$here/models.yml" "$here/config.yml" "$root/omp-agent/"
(cd "$root/work" && git init -q 2>/dev/null || true)
bridge="$repo/host/teleflock-bridge/teleflock-bridge.ts"
fifo="$root/probe.fifo"
rm -f "$fifo" "$root/frames.jsonl" && mkfifo "$fifo"
start() { local log="$1"; shift; setsid nohup "$run" "$lab" -- "$@" >"$log" 2>&1 </dev/null & }
setsid nohup "$run" "$lab" -- sleep 100000 >"$fifo" 2>/dev/null </dev/null &
start "$root/logs/mock.out" env "MOCK_LOG=$root/logs/mock.log" bun "$here/mock.ts"
TF_LAB_CWD="$repo" setsid nohup "$run" "$lab" -- bun host/teleflock-bridge/probe.ts "$root/probe" --out "$root/frames.jsonl" --subscribe <"$fifo" >"$root/probe.log" 2>&1 &
sleep 1.5
TF_LAB_CWD="$root/work" "$run" "$lab" -- env TMUX_TMPDIR="$root/run" tmux -L bcx -f /dev/null new-session -d -s bcx -x 160 -y 48 \
  "TF_BRIDGE_SOCK=$root/probe/bridge.sock omp --model mock/lab-1 -e $bridge"
bun "$here/drive.ts" "$lab" 2>&1 | tee "$root/drive.log"
echo "lab $lab done; evidence in $root (stop with scripts/lab/stop $lab)"
