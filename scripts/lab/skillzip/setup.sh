#!/usr/bin/env bash
# Skill-archive lab setup (architecture §3.26 "Skills from an archive"): the real stack inside
# scripts/lab/run <lab>: a lab herdr server, real omp with an isolated agent dir and HOME, tf-hostd,
# and a mock Anthropic provider (mock.ts) that logs the skills each request's system prompt lists.
#
# Usage: scripts/lab/skillzip/setup.sh [--hostd BIN] [--fresh] <lab> <relay-port>
#   <lab>          skillzip-<name> (≤ 18 characters: herdr's socket path must fit sun_path); the
#                  herdr session is tf-lab-<lab>, the lab lives in /tmp/tf-lab-<lab>
#   <relay-port>   loopback port of the lab tf-hostd's collab relay
#   --hostd BIN    the tf-hostd to run (default $CARGO_TARGET_DIR/debug/tf-hostd); copied into
#                  the lab's bin/ first, so a rebuild of a shared target never swaps the daemon
#   --fresh        stop the lab and delete /tmp/tf-lab-<lab> first
# Starts the lab's herdr server, the mock (127.0.0.1:18793) and `tf-hostd daemon`; writes
# /tmp/tf-lab-<lab>/lab.env for drive.ts. Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="${CARGO_TARGET_DIR:-$repo/target}/debug/tf-hostd"
fresh=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -ge 2 ] || { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64; }
lab="$1" relay="$2"
[[ "$lab" =~ ^skillzip-[a-z0-9-]+$ ]] || { echo "setup: lab names start with skillzip- ([a-z0-9-])" >&2; exit 64; }
[ "${#lab}" -le 18 ] || { echo "setup: lab name $lab is too long for herdr's socket path (18 characters at most)" >&2; exit 64; }
[[ "$relay" =~ ^[0-9]+$ ]] || { echo "setup: bad relay port $relay" >&2; exit 64; }
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18793
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null; fi
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
port_busy "$mock_port" && { echo "setup: 127.0.0.1:$mock_port is taken (another lab's mock?)" >&2; exit 69; }
port_busy "$relay" && { echo "setup: relay port $relay is taken" >&2; exit 69; }

"$run" "$lab" -- true # creates the lab's directories
home="$root/teleflock" agent="$root/omp-agent" work="$root/work" logs="$root/logs" bin="$root/bin"
mkdir -p "$home/ext" "$agent" "$logs" "$work" "$bin"
# Pinned copy: another agent's rebuild of the shared target must not swap the daemon under the lab.
cp "$hostd" "$bin/tf-hostd"
build="$(sha256sum "$bin/tf-hostd" | cut -c1-16) $(stat -c %y "$hostd")"
hostd="$bin/tf-hostd"
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n  displayName: %s\n' "$relay" "$session" >"$home/omp-overlay.yml"
cp "$repo/host/teleflock-bridge/teleflock-bridge.ts" "$home/ext/teleflock-bridge.ts"
cp "$here/models.yml" "$here/config.yml" "$agent/"
printf '# Skill-archive lab repo\n\nA project for project-scope skills.\n' >"$work/README.md"
TF_LAB_CWD="$work" "$run" "$lab" -- sh -c 'git init -q -b main && git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "lab repo"'

start() { # <name> <log> <command…>
  local name="$1" log="$2"
  shift 2
  setsid nohup "$run" "$lab" -- "$@" >"$log" 2>&1 </dev/null &
  echo $! >"$logs/$name.pid"
}
wait_for() { # <what> <seconds> <test…>
  local what="$1" secs="$2"
  shift 2
  for _ in $(seq 1 $((secs * 4))); do "$@" && return 0; sleep 0.25; done
  echo "setup: $what did not come up within ${secs}s" >&2
  return 1
}

start herdr "$logs/herdr.log" herdr --session "$session" server
herdr_up() { "$run" "$lab" -- herdr --session "$session" status server 2>/dev/null | grep -q 'status: running'; }
wait_for "herdr server ($session)" 30 herdr_up
# herdr's omp integration (state tracking), installed into the lab home, then into the lab's agent dir.
mkdir -p "$root/home/.omp/agent/extensions" "$agent/extensions"
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.log" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
start hostd "$logs/hostd.stderr" env "TF_HOSTD_LOG=info" "$hostd" --relay-port "$relay" daemon
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"

cat >"$root/lab.env" <<EOF
LAB=$lab
ROOT=$root
SESSION=$session
RELAY_PORT=$relay
HOSTD=$hostd
HOSTD_BUILD=$build
HOSTD_HOME=$home
OMP_AGENT=$agent
WORK=$work
LOGS=$logs
MKZIP=$here/mkzip.py
EOF
echo "lab $lab ready ($("$hostd" --version), copy of $build)"
echo "drive:   scripts/lab/run $lab -- bun $here/drive.ts --lab-env $root/lab.env"
echo "stop:    scripts/lab/stop $lab --purge"
