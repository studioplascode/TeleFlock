#!/usr/bin/env bash
# Ask forms lab (bridge 2.9.0, 2.13.0): real omp with the working tree's bridge against the fake hostd
# (host/teleflock-bridge/probe.ts) and a mock Anthropic provider (mock.ts), omp's TUI in a lab-own tmux
# server. The probe answers omp's ask forms as hostd would, and the mock logs the tool result each
# form gave the model:
#   form4   four questions, one skipped               → the other three and the hidden input
#   finish  two answered, then "send answers so far"  → those two and the hidden input
#   deck    a <booldeck> of three cards: Fix, Ignore, skip → n_plus_one true, stale_badge false
#   notes   the deck, a note on each: Fix; skipped, then brought back and Ignored; the last not decided
#           → the same answers, and the three notes as omp tells its own (omp ≥ 19.7)
#   steer   two answered, then a message sent instead → omp's "Ask interrupted by message" with both
# Evidence in the lab dir: probe.log (the dialogs, one line each), frames.jsonl (every frame), and
# logs/mock.log (`result <kind>: …`); copied with a summary to target/shots/AskForms/lab/.
# Usage: scripts/lab/askforms/run.sh <lab>   (lab names start with afm-; stop with scripts/lab/stop <lab> --purge)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
lab="${1:?lab name}"
[[ "$lab" =~ ^afm-[a-z0-9-]+$ ]] || { echo "run: lab names start with afm-" >&2; exit 64; }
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
TF_LAB_CWD="$root/work" "$run" "$lab" -- env TMUX_TMPDIR="$root/run" tmux -L afm -f /dev/null new-session -d -x 180 -y 50 \
  "TF_BRIDGE_SOCK=$root/probe/bridge.sock omp --model mock/lab-1 -e $bridge"
say() { printf '%s\n' "$*" >"$fifo"; }
wait_for() { for _ in $(seq 1 "$2"); do grep -q "$1" "$root/probe.log" && return 0; sleep 0.5; done; echo "run: no '$1' in probe.log" >&2; return 1; }
# The n-th dialog the bridge offered (ui-request lines, not their ends).
dialogs() { grep -cE 'ui-request [0-9]+ ' "$root/probe.log" || true; }
wait_dialog() { for _ in $(seq 1 120); do [ "$(dialogs)" -ge "$1" ] && { sleep 0.3; return 0; }; sleep 0.25; done; echo "run: no dialog #$1" >&2; return 1; }
wait_result() { for _ in $(seq 1 120); do grep -q "result $1" "$root/logs/mock.log" 2>/dev/null && return 0; sleep 0.25; done; echo "run: no result for $1" >&2; return 1; }
turns() { grep -c 'event agent_end' "$root/probe.log" || true; }
wait_turns() { for _ in $(seq 1 120); do [ "$(turns)" -ge "$1" ] && return 0; sleep 0.25; done; echo "run: turn $1 did not end" >&2; return 1; }
wait_for "< hello" 60
wait_for "resync" 20

# form4: name, skip the language, Docs (the checkbox loop: tick, then Next), a note.
say 'prompt {"text":"ASKF-FORM4 please"}'
wait_dialog 1; say 'answer teleflock'
wait_dialog 2; say 'skip'
wait_dialog 3; say 'answer Docs'
wait_dialog 4; say 'answer Next →'
wait_dialog 5; say 'answer ship it'
wait_result form4; wait_turns 1

# finish: name and language, then the answers so far.
say 'prompt {"text":"ASKF-FINISH please"}'
wait_dialog 6; say 'answer alpha'
wait_dialog 7; say 'answer Rust'
wait_dialog 8; say 'finish'
wait_result finish; wait_turns 2

# deck: Fix, Ignore, skip.
say 'prompt {"text":"ASKF-DECK please"}'
wait_dialog 9; say 'answer Fix'
wait_dialog 10; say 'answer Ignore'
wait_dialog 11; say 'skip'
wait_result deck; wait_turns 3

# notes: Fix with one, skip with one, back to that card (its note is there) and Ignore, then the answers so far with one on the last.
say 'prompt {"text":"ASKF-NOTES please"}'
wait_dialog 12; say 'note only on /orders'; say 'answer Fix'
wait_dialog 13; say 'note ask ana first'; say 'skip'
wait_dialog 14; say 'back'
wait_dialog 15; say 'answer Ignore'
wait_dialog 16; say 'note quarantined since May'; say 'finish'
wait_result notes; wait_turns 4

# steer: name and language, then a message instead of the rest.
say 'prompt {"text":"ASKF-STEER please"}'
wait_dialog 17; say 'answer beta'
wait_dialog 18; say 'answer Rust'
wait_dialog 19; say 'prompt {"text":"Never mind the rest, I will decide later.","delivery":"steer"}'
wait_result steer || true
sleep 2

out="$repo/target/shots/AskForms/lab"
mkdir -p "$out"
cp "$root/probe.log" "$out/probe.log"
cp "$root/logs/mock.log" "$out/mock.log"
grep -h '"ui-request"' "$root/frames.jsonl" >"$out/dialogs.jsonl" || true
check() { # <kind> <expected tool result text> (an interrupted ask is an error result: `result <kind> (error): …`)
  if grep -F "result $1" "$root/logs/mock.log" | grep -qF ": $2"; then echo "PASS $1: $2"; else echo "FAIL $1: wanted $2; got: $(grep -h "result $1" "$root/logs/mock.log" | sed 's/^[^ ]* //')"; fi
}
{
  echo "ask forms lab $lab, $(date -u +%FT%TZ), $("$run" "$lab" -- omp --version 2>/dev/null | head -1)"
  check form4 'User answers: { "ticket": "T-9", "name": "teleflock", "areas": [ "docs" ], "note": "ship it" }'
  check finish 'User answers: { "ticket": "T-9", "name": "alpha", "lang": "rs" }'
  check deck 'User answers: { "n_plus_one": true, "stale_badge": false }'
  check notes 'User answers: { "n_plus_one": true, "stale_badge": false } Option notes: - N+1 queries in /orders: Fix [n_plus_one=true] — only on /orders - Badge count lags after logout: Ignore [stale_badge=false] — ask ana first - The login test is flaky: Skip [flaky] — quarantined since May'
  check steer 'Ask interrupted by message. Answers the user gave before it: { "name": "beta", "lang": "rs" }'
} | tee "$out/summary.txt"
echo "lab $lab done; evidence: $out; omp logs: $root/home/.omp/logs"
