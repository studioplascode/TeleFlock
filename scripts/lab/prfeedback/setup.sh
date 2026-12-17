#!/usr/bin/env bash
# PR feedback lab setup (architecture §3.46 "PR feedback finds its agent"): the triggers lab
# (scripts/lab/triggers/setup.sh: a lab herdr server, real omp on the models lab's mock Anthropic provider, a
# git repository whose `origin` is https://github.com/lab/repo.git, one network namespace with nothing but
# loopback) with this lab's fake gh (./gh: pull requests, review comments, pull request comments and reviews
# of lab/repo from <lab>/gh/*.json, issue comments, `gh issue comment`) in place of the triggers lab's, this
# lab's mock (./mock.ts: the models lab's, which can also make an agent run a command) in place of the models
# lab's, and its tf-hostd started again with PR feedback's watch every 3 s (TF_HOSTD_PR_FEEDBACK_EVERY,
# honoured on lab homes only).
#
# Usage: scripts/lab/prfeedback/setup.sh [--hostd BIN] <lab> <relay-port>
#   --hostd BIN   the tf-hostd to copy into the lab and run (default $CARGO_TARGET_DIR/debug/tf-hostd)
# The lab is purged first. Writes /tmp/tf-lab-<lab>/lab.env for drive.ts. Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="${CARGO_TARGET_DIR:-$repo/target}/debug/tf-hostd"
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] || { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64; }
lab="$1"
relay="$2"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
root="/tmp/tf-lab-$lab"

"$repo/scripts/lab/stop" "$lab" --purge >/dev/null 2>&1 || true
# The lab runs its own copy of the binary.
mkdir -p "$root/hostd-bin"
cp "$hostd" "$root/hostd-bin/tf-hostd"
"$repo/scripts/lab/triggers/setup.sh" --hostd "$root/hostd-bin/tf-hostd" "$lab" "$relay"

# This lab's gh in place of the triggers lab's (tf-hostd looks gh up on PATH for every call).
cp "$here/gh" "$root/bin/gh"
for f in pulls pull-comments issue-comments reviews-7; do echo '[]' >"$root/gh/$f.json"; done
# shellcheck disable=SC1091
. "$root/lab.env"
read -r -a enter <<<"$NSENTER"

# This lab's mock in place of the models lab's, on its port (the lab's omp is configured for it).
kill "$(cat "$LOGS/mock.pid")" 2>/dev/null || true
for _ in $(seq 1 40); do "${enter[@]}" bash -c "exec 2>/dev/null 3<>/dev/tcp/127.0.0.1/$MOCK_PORT" || break; sleep 0.25; done
setsid nohup "$run" "$lab" -- "${enter[@]}" env "MOCK_LOG=$MOCK_LOG" "MOCK_PORT=$MOCK_PORT" bun "$here/mock.ts" >"$LOGS/mock.out" 2>&1 </dev/null &
echo $! >"$LOGS/mock.pid"
for _ in $(seq 1 80); do "${enter[@]}" bash -c "exec 2>/dev/null 3<>/dev/tcp/127.0.0.1/$MOCK_PORT" && break; sleep 0.25; done

# tf-hostd again, with the watch every 3 s: stop the triggers lab's (the lab's own daemon, through its socket).
"$run" "$lab" -- "${enter[@]}" "$root/hostd-bin/tf-hostd" --relay-port "$relay" stop --force >"$LOGS/hostd-stop.log" 2>&1 || true
for _ in $(seq 1 80); do [ -S "$HOSTD_HOME/run/hostd.sock" ] || break; sleep 0.25; done
setsid nohup "$run" "$lab" -- "${enter[@]}" bash -c "PATH=$root/bin:\$PATH TF_HOSTD_PR_FEEDBACK_EVERY=3 TF_HOSTD_PR_FEEDBACK_BATCH=5 TF_HOSTD_LOG=info,tf_hostd::prfeedback=debug exec $root/hostd-bin/tf-hostd --relay-port $relay daemon" \
  >"$LOGS/hostd.stderr" 2>&1 </dev/null &
echo $! >"$LOGS/hostd.pid"
for _ in $(seq 1 120); do [ -S "$HOSTD_HOME/run/hostd.sock" ] && break; sleep 0.25; done
[ -S "$HOSTD_HOME/run/hostd.sock" ] || { echo "setup: tf-hostd did not come back (see $LOGS/hostd.stderr)" >&2; exit 1; }
echo "PRFB_EVERY=3" >>"$root/lab.env"
echo "PRFB_BATCH=5" >>"$root/lab.env"
echo "lab $lab ready for PR feedback; drive: scripts/lab/run $lab -- $NSENTER bun $here/drive.ts --lab-env $root/lab.env [issues]"
