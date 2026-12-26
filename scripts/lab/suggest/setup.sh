#!/usr/bin/env bash
# Suggest work lab (architecture §3.49, §6.39): suggest.work and the panel's batch send against the real stack
# inside scripts/lab/run suggest. A lab herdr server (session tf-lab-suggest, omp integration installed) with one
# workspace, the repository ./repo.sh makes (<lab>/home/src/lab-app: TODO clusters in a file and a folder, a lone
# FIXME, files that must not count; origin https://github.com/lab/app.git) and the one ./trick.sh makes
# (<lab>/home/src/lab-trick: tracked names holding newlines that would report TODOs in .git/hooks/, ~ and ../); a
# fake gh (./gh: GitHub's GraphQL answers from ./github.json: the user's red pull request #57, the agent-ok issue
# #146 with an outsider's "Maintainer update" comment, an "AI ready" issue, a quiet bug a member labelled, issues
# that must be left out, an outsider's and a bot-labelled quiet one among them; every call logged) first on PATH;
# the installed omp pinned into the lab with every role on the references lab's mock (scripts/lab/refs/mock.ts on
# 127.0.0.1:18849, every request's user text in logs/mock.jsonl); tf-devserver (127.0.0.1:7449) driving the lab's
# tf-hostd (relay 47849) as a local host, and the UI from `vite dev` with ./vite.config.ts (127.0.0.1:1449).
#
# Usage: scripts/lab/suggest/setup.sh [--hostd BIN] [--devserver BIN] [--omp BIN] [--fresh]
#   --hostd BIN      default $CARGO_TARGET_DIR/debug/tf-hostd (else target/debug/tf-hostd)
#   --devserver BIN  default next to the tf-hostd
#   --omp BIN        default ~/.local/bin/omp
#   --fresh          stop the lab and delete /tmp/tf-lab-suggest first
# The lab runs only copies of the binaries (<lab>/pinned, <lab>/bin/omp); lab.env records their sources.
# Then: bun scripts/lab/suggest/drive.ts   (see drive.ts; it starts Chromium inside the lab)
# Page:  the URL setup prints.
# Stop:  scripts/lab/stop suggest --purge
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
hostd="${CARGO_TARGET_DIR:-$repo/target}/debug/tf-hostd"
devserver=""
omp="${HOME:-/root}/.local/bin/omp"
fresh=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostd) hostd="$2"; shift 2 ;;
    --devserver) devserver="$2"; shift 2 ;;
    --omp) omp="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    *) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64 ;;
  esac
done
hostd="$(readlink -f "$hostd")"
devserver="$(readlink -f "${devserver:-$(dirname "$hostd")/tf-devserver}")"
omp="$(readlink -f "$omp")"
for bin in "$hostd" "$devserver" "$omp"; do [ -x "$bin" ] || { echo "setup: no binary at $bin" >&2; exit 66; }; done

lab=suggest
root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
mock_port=18849
dev_port=7449
vite_port=1449
relay=47849
[ "$fresh" = 1 ] && { "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true; }

port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$mock_port" "$dev_port" "$vite_port" "$relay"; do
  port_busy "$p" && { echo "setup: 127.0.0.1:$p is taken; stop whatever holds it first" >&2; exit 69; }
done

# Pinned copies: the shared target dir can be rebuilt by anyone at any moment. The fake gh and the omp copy come
# first on the PATH of the lab's login shells (tf-hostd reads PATH from one) and herdr's panes.
home="$root/home"
mkdir -p "$root/bin" "$root/pinned" "$root/forge" "$root/logs" "$home"
pin() { cp "$1" "$2.tmp" && mv "$2.tmp" "$2"; }
pin "$omp" "$root/bin/omp"
pin "$hostd" "$root/pinned/tf-hostd"
pin "$devserver" "$root/pinned/tf-devserver"
cp "$here/gh" "$root/bin/"
cp "$here/github.json" "$root/forge/"
rm -f "$root/forge/GH_SIGNED_OUT"
: >"$root/logs/gh.log"
: >"$root/logs/mock.jsonl"
lab_path="$("$run" "$lab" --print-env | sed -n 's/^PATH=//p')"
for rc in .profile .bashrc; do printf 'export PATH="%s:%s"\n' "$root/bin" "$lab_path" >"$home/$rc"; done
"$run" "$lab" -- true # creates the lab's directories
token="$("$repo/scripts/lab/token" "$root/devserver.token")"
agent="$root/omp-agent"
logs="$root/logs"
data="$root/devserver"
src="$home/src"
mkdir -p "$agent" "$data" "$src"
# The references lab's keyless mock provider and omp settings, on this lab's port.
sed "s#127\.0\.0\.1:18893#127.0.0.1:$mock_port#" "$repo/scripts/lab/refs/models.yml" >"$agent/models.yml"
cp "$repo/scripts/lab/refs/config.yml" "$agent/"
printf '{"profiles":[{"id":"lab","name":"Lab","kind":"local","herdrSession":"%s","autoConnect":true,"relayPort":%s}]}\n' "$session" "$relay" >"$data/hosts.json"

# The origin is made up: git never reaches a real forge from the lab (a worktree's base fetch fails at once, as
# it does offline).
"$run" "$lab" -- git config --global http.proxy http://127.0.0.1:9
TF_LAB_CWD="$src" "$run" "$lab" -- bash "$here/repo.sh" "$src/lab-app" >"$logs/repo.log" 2>&1
TF_LAB_CWD="$src" "$run" "$lab" -- bash "$here/trick.sh" "$src/lab-trick" >>"$logs/repo.log" 2>&1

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
# herdr installs its omp integration only outside PI_CODING_AGENT_DIR: into the lab home, then copied.
mkdir -p "$home/.omp/agent/extensions" "$agent/extensions"
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi
"$run" "$lab" -- herdr --session "$session" workspace create --cwd "$src/lab-app" --label lab-app --no-focus >/dev/null

start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.jsonl" "MOCK_PORT=$mock_port" bun "$repo/scripts/lab/refs/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
start devserver "$logs/devserver.log" "$root/pinned/tf-devserver" --bind "127.0.0.1:$dev_port" --data-dir "$data" \
  --hostd-bin "$root/pinned/tf-hostd" --token-file "$root/devserver.token" --allow-origin "http://127.0.0.1:$vite_port"
wait_for "tf-devserver (127.0.0.1:$dev_port)" 30 port_busy "$dev_port"
TF_LAB_CWD="$repo" start vite "$logs/vite.log" bunx vite --config "$here/vite.config.ts" --host 127.0.0.1 --port "$vite_port" --strictPort
wait_for "vite (127.0.0.1:$vite_port)" 60 port_busy "$vite_port"

url="http://127.0.0.1:$vite_port/?core=ws://127.0.0.1:$dev_port/ws&token=$token"
cat >"$root/lab.env" <<EOF
LAB=$root
NAME=$lab
SESSION=$session
RELAY_PORT=$relay
HOSTD=$root/pinned/tf-hostd
HOSTD_FROM=$hostd
HOSTD_SHA256=$(sha256sum "$root/pinned/tf-hostd" | cut -d' ' -f1)
HOSTD_BUILT=$(date -u -r "$hostd" +%FT%TZ)
HOSTD_HOME=$root/teleflock
OMP=$root/bin/omp
LOGS=$logs
MOCK_LOG=$logs/mock.jsonl
GH_LOG=$logs/gh.log
REPO=$src/lab-app
TRICK=$src/lab-trick
WS=ws://127.0.0.1:$dev_port/ws?token=$token
URL=$url
EOF
echo "lab $lab ready ($("$root/pinned/tf-hostd" --version); $("$run" "$lab" -- "$root/bin/omp" --version 2>/dev/null | head -1))"
echo "page:  $url"
echo "drive: bun scripts/lab/suggest/drive.ts"
echo "stop:  scripts/lab/stop $lab --purge"
