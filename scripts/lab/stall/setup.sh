#!/usr/bin/env bash
# Stall lab: how the app feels while the server does not answer. The real stack inside scripts/lab/run <lab>: a
# lab herdr server, real omp on a mock provider (mock.ts), tf-devserver (the app's core) driving the lab's tf-hostd
# as a local host, and a built UI it serves. drive.ts then plays the user in headless Chromium while tf-hostd is
# frozen (SIGSTOP: connected, silent) and measures how long each action takes to show on screen.
#
# Usage: scripts/lab/stall/setup.sh [--hostd BIN] [--devserver BIN] --ui DIR [--fresh] <lab>
#   <lab>            stall-<name> (≤ 18 characters: herdr's socket path must fit sun_path)
#   --hostd BIN      the tf-hostd the devserver deploys (default target/debug/tf-hostd)
#   --devserver BIN  default target/debug/tf-devserver
#   --ui DIR         a built UI (`bunx vite build --outDir DIR`)
#   --fresh          stop the lab and delete /tmp/tf-lab-<lab> first
#
# Starts herdr, the mock (127.0.0.1:18811) and tf-devserver (127.0.0.1:7511; relay port 47811); writes
# /tmp/tf-lab-<lab>/lab.env. Logs: /tmp/tf-lab-<lab>/logs, teleflock/hostd.log. Stop with scripts/lab/stop <lab> [--purge].
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="$repo/target/debug/tf-hostd"
devserver="$repo/target/debug/tf-devserver"
ui=""
fresh=0
usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --devserver) devserver="$2"; shift 2 ;;
    --ui) ui="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) usage; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
[ $# -eq 1 ] && [ -n "$ui" ] || { usage >&2; exit 64; }
lab="$1"
[[ "$lab" =~ ^stall-[a-z0-9-]+$ ]] || { echo "setup: lab names start with stall- ([a-z0-9-])" >&2; exit 64; }
[ "${#lab}" -le 18 ] || { echo "setup: lab name $lab is too long for herdr's socket path (18 characters at most)" >&2; exit 64; }
hostd="$(readlink -f "$hostd")" devserver="$(readlink -f "$devserver")" ui="$(readlink -f "$ui")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
[ -x "$devserver" ] || { echo "setup: no tf-devserver at $devserver" >&2; exit 66; }
[ -f "$ui/index.html" ] || { echo "setup: no built UI in $ui (bunx vite build --outDir $ui)" >&2; exit 66; }

root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18811 dev_port=7511 relay=47811
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null; fi
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$mock_port" "$dev_port" "$relay"; do
  port_busy "$p" && { echo "setup: 127.0.0.1:$p is taken; stop whatever holds it first" >&2; exit 69; }
done

"$run" "$lab" -- true # creates the lab's directories
token="$("$repo/scripts/lab/token" "$root/devserver.token")"
home="$root/home" agent="$root/omp-agent" logs="$root/logs" data="$root/devserver" work="$root/home/src/stall-lab"
mkdir -p "$agent" "$logs" "$data" "$root/pinned" "$work"
# Pinned copies: a rebuild of the target mid-run must not swap the binaries under the lab.
pin() { cp "$1" "$2.tmp" && mv "$2.tmp" "$2"; }
pin "$hostd" "$root/pinned/tf-hostd"
pin "$devserver" "$root/pinned/tf-devserver"
rm -rf "$root/pinned/ui" && cp -r "$ui" "$root/pinned/ui"
cp "$here/models.yml" "$here/config.yml" "$agent/"
printf '{"profiles":[{"id":"lab","name":"Lab","kind":"local","herdrSession":"%s","autoConnect":true,"relayPort":%s}]}\n' "$session" "$relay" >"$data/hosts.json"
printf '# Stall lab\n\nA folder for the agents under test.\n' >"$work/README.md"
TF_LAB_CWD="$work" "$run" "$lab" -- sh -c 'git init -q -b main && git add -A && git -c user.name=lab -c user.email=lab@example.invalid commit -qm "stall lab"' >"$logs/repo.log" 2>&1

# Long-lived processes, detached from this shell (scripts/lab/run execs, so each pid is the process).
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
# herdr refuses to install its omp integration while PI_CODING_AGENT_DIR points Pi and omp at one
# dir (the lab's): install it into the lab home's ~/.omp/agent, then copy it into the lab's agent dir.
mkdir -p "$home/.omp/agent/extensions" "$agent/extensions"
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi
: >"$logs/mock.log"
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.log" "MOCK_PORT=$mock_port" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
start devserver "$logs/devserver.log" "$root/pinned/tf-devserver" --bind "127.0.0.1:$dev_port" --data-dir "$data" \
  --hostd-bin "$root/pinned/tf-hostd" --token-file "$root/devserver.token" --static "$root/pinned/ui"
wait_for "tf-devserver (127.0.0.1:$dev_port)" 30 port_busy "$dev_port"
wait_for "tf-hostd (the devserver deploys and starts it)" 90 test -S "$root/teleflock/run/hostd.sock"

cat >"$root/lab.env" <<ENV
LAB=$lab
ROOT=$root
SESSION=$session
WORK=$work
LOGS=$logs
MOCK_LOG=$logs/mock.log
HOSTD_LOCK=$root/teleflock/run/hostd.lock
HERDR_PID=$(cat "$logs/herdr.pid")
WS=ws://127.0.0.1:$dev_port/ws?token=$token
URL=http://127.0.0.1:$dev_port/?token=$token
ENV
echo "lab $lab ready ($("$root/pinned/tf-hostd" --version))"
echo "page:  http://127.0.0.1:$dev_port/?token=$token"
echo "drive: bun scripts/lab/stall/drive.ts $lab"
echo "stop:  scripts/lab/stop $lab --purge"
