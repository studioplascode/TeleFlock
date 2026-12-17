#!/usr/bin/env bash
# Prune lab (architecture §3.17 "Rebuildable folders"): the real stack inside scripts/lab/run prune: a lab
# herdr server (session tf-lab-prune, omp's herdr integration installed), the mock model provider (mock.ts,
# 127.0.0.1:18902), the lab's tf-hostd daemon (relay 47902, home /tmp/tf-lab-prune/teleflock) with this
# tree's bridge, and the installed omp on the mock. A repository `app` (a bare remote beside it; its
# main checkout open in a herdr workspace; it tracks .teleflock-pruning.notes/todo.md, a path only named
# like a folder a prune sets aside) with five linked worktrees under home/src/app-wt:
#   idle        a real `cargo build` (target/, cargo's own hard links in it); node_modules/ and
#               web/node_modules/ whose packages are partly hard links into a package store outside the
#               worktree (as bun and pnpm make them), a file linked twice inside, and symlinks: one to a
#               package outside, one inside; a tracked build/ (git ignores build/, but a file in it is
#               tracked) with an ignored file beside it; coverage/, which git doesn't ignore; .env; a
#               symlink `dist` (an allowlisted name, ignored) to a folder outside; a .venv/ (ignored) whose
#               src/pkg is a git clone with an uncommitted change, as `pip install -e git+…` leaves one; a
#               venv/ (ignored) whose src/hgpkg is a Mercurial checkout (its .hg made by hand: no hg here)
#               with an uncommitted change, as `pip install -e hg+…` leaves one; uncommitted changes (a
#               changed tracked file, the tracked .teleflock-pruning.notes/todo.md changed, an untracked note)
#   busy-agent  target/; drive.ts starts an omp agent in it (agent.start, model mock/lab-1)
#   busy-open   target/; drive.ts has a process outside it hold a file in its target/ open
#   slow        node_modules/ and target/, 4 000 files each: drive.ts stops a prune of it midway, and
#               kills and starts tf-hostd again midway through another (the lab's tf-hostd pauses
#               40 ms every 64 entries it deletes, TF_HOSTD_PRUNE_PAUSE_MS); an untracked folder only named
#               like one a prune sets aside (.teleflock-pruning.stray.0badc0de/)
#   notes       its only change: the tracked .teleflock-pruning.notes/todo.md changed; drive.ts deletes it
#               with Delete all as the page confirms it
# drive.ts then plays the app's Prune against the lab tf-hostd.
#
# Usage: scripts/lab/prune/setup.sh [--hostd BIN] [--fresh]
#   --hostd BIN   the tf-hostd to run (default $CARGO_TARGET_DIR/debug/tf-hostd, else target/debug/tf-hostd);
#                 the lab runs its own copy
#   --fresh       stop the lab and delete /tmp/tf-lab-prune first
# Then: scripts/lab/run prune -- bun scripts/lab/prune/drive.ts
# Stop: scripts/lab/stop prune --purge
# Logs: /tmp/tf-lab-prune/logs (drive.log, mock.jsonl, herdr.log, hostd.stderr; hostd: teleflock/hostd.log).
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
    *) sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64 ;;
  esac
done
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
lab=prune
root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
relay=47902
mock_port=18902
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true; fi
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$mock_port" "$relay"; do port_busy "$p" && { echo "setup: 127.0.0.1:$p is taken" >&2; exit 69; }; done

"$run" "$lab" -- true # creates the lab's directories
home="$root/teleflock" agent="$root/omp-agent" logs="$root/logs" src="$root/home/src"
mkdir -p "$home/ext" "$agent/extensions" "$logs" "$src" "$root/pinned" "$root/home/.omp/agent/extensions"
# A pinned copy: a rebuild of the shared target mid-run must not swap the binary under the lab.
cp "$hostd" "$root/pinned/tf-hostd.tmp" && mv "$root/pinned/tf-hostd.tmp" "$root/pinned/tf-hostd"
hostd="$root/pinned/tf-hostd"
printf 'collab:\n  autoStart: control\n  relayUrl: ws://127.0.0.1:%s\n' "$relay" >"$home/omp-overlay.yml"
cp "$repo/host/teleflock-bridge/teleflock-bridge.ts" "$home/ext/teleflock-bridge.ts"
cp "$here/models.yml" "$here/config.yml" "$agent/"

# The repository and its worktrees (no network: cargo builds a crate without dependencies, offline; without the
# caller's sccache, whose server a lab must not start or use).
TF_LAB_CWD="$src" "$run" "$lab" -- bash -c '
  set -e
  g() { git -c user.name=lab -c user.email=lab@example.invalid "$@"; }
  fill() { mkdir -p "$(dirname "$1")" && head -c "$2" /dev/zero >"$1"; } # <file> <bytes>: real pages, no holes
  git init -q --bare app.git
  git init -q -b main app
  cd app
  printf "target/\nnode_modules/\nbuild/\ndist\n.env\n.venv/\nvenv/\n" >.gitignore
  mkdir -p .teleflock-pruning.notes && printf "# notes this repository tracks\n" >.teleflock-pruning.notes/todo.md
  printf "[package]\nname = \"app\"\nversion = \"0.1.0\"\nedition = \"2021\"\n" >Cargo.toml
  mkdir -p src web build && printf "fn main() {\n    println!(\"prune lab\");\n}\n" >src/main.rs
  printf "{\"name\": \"app\", \"private\": true}\n" >package.json
  printf "{\"lockfileVersion\": 1, \"workspaces\": {}}\n" >bun.lock
  printf "{\"name\": \"web\", \"private\": true}\n" >web/package.json
  printf "# app\n" >README.md
  printf "tracked: git keeps this file in build/\n" >build/keep.txt
  cargo generate-lockfile --offline -q
  git add -A && git add -f build/keep.txt
  g commit -qm "prune lab"
  git remote add origin "$(cd .. && pwd)/app.git" && git push -q -u origin main
  wt="$(cd .. && pwd)/app-wt"
  for name in idle busy-agent busy-open slow notes; do git worktree add -q -b "lab/$name" "$wt/$name" main; done

  # A package store outside the worktrees (bun and pnpm link node_modules from theirs), a package and a
  # folder outside they link to.
  store="$(cd .. && pwd)/.pkg-store" out="$(cd .. && pwd)/outside"
  fill "$store/react@18.3.1/index.js" 8388608
  fill "$store/lodash@4.17.21/lodash.js" 4194304
  fill "$store/vite@6.0.0/client.js" 2097152
  mkdir -p "$out/linked-dep" "$out/dist"
  printf "module.exports = 1;\n" >"$out/linked-dep/index.js"
  printf "outside: never deleted\n" >"$out/linked-dep/keep.txt"
  printf "<html>outside</html>\n" >"$out/dist/index.html"

  cd "$wt/idle"
  RUSTC_WRAPPER= cargo build --offline -q
  fill target/debug/deps/libbulk-0a1b2c3d.rlib 50331648
  fill node_modules/app-own/big.bin 41943040
  fill node_modules/app-own/dist/a.js 6291456
  ln node_modules/app-own/dist/a.js node_modules/app-own/dist/b.js
  printf "#!/usr/bin/env node\n" >node_modules/app-own/cli.js
  mkdir -p node_modules/react node_modules/lodash node_modules/.bin web/node_modules/vite/dist
  ln "$store/react@18.3.1/index.js" node_modules/react/index.js
  ln "$store/lodash@4.17.21/lodash.js" node_modules/lodash/lodash.js
  ln -s ../app-own/cli.js node_modules/.bin/app
  ln -s "$out/linked-dep" node_modules/linked-dep
  fill web/node_modules/vite/dist/node.js 16777216
  ln "$store/vite@6.0.0/client.js" web/node_modules/vite/dist/client.js
  fill build/generated.o 2097152
  mkdir -p coverage && printf "TN:\nSF:src/main.rs\nend_of_record\n" >coverage/lcov.info
  printf "SECRET=lab-secret-123\n" >.env
  ln -s "$out/dist" dist
  # A virtualenv with an editable install from git: pip clones it into .venv/src, a checkout whose work may be
  # nowhere else.
  fill .venv/lib/python3.12/site-packages/labdep/core.so 4194304
  mkdir -p .venv/src/pkg && git -C .venv/src/pkg init -q -b main
  printf "VERSION = 1\n" >.venv/src/pkg/pkg.py
  git -C .venv/src/pkg add -A && g -C .venv/src/pkg commit -qm "pkg"
  printf "VERSION = 2  # uncommitted\n" >.venv/src/pkg/pkg.py
  # A virtualenv with an editable install from Mercurial (`pip install -e hg+…`): a checkout of another
  # system, its .hg made by hand.
  fill venv/lib/python3.12/site-packages/hgdep/core.so 1048576
  mkdir -p venv/src/hgpkg/.hg/store/data
  printf "dotencode\nfncache\nrevlogv1\nstore\n" >venv/src/hgpkg/.hg/requires
  fill venv/src/hgpkg/.hg/store/data/hgpkg.py.i 4096
  printf "VERSION = 2  # uncommitted, in a Mercurial checkout\n" >venv/src/hgpkg/hgpkg.py
  printf "    // uncommitted\n" >>src/main.rs
  printf "%s\n" "- a change under a tracked path named like a folder set aside" >>.teleflock-pruning.notes/todo.md
  printf "notes, never committed\n" >notes.md

  cd "$wt/busy-agent" && fill target/debug/app-agent.bin 8388608
  cd "$wt/busy-open" && fill target/debug/out.bin 8388608 && printf "build log\n" >target/debug/build.log
  # Many small files (one block each, written by the shell itself): deleting them takes a while.
  cd "$wt/slow"
  for top in node_modules target; do
    for p in $(seq 1 40); do
      mkdir -p "$top/p$p"
      for i in $(seq 1 100); do printf "%4096s" x >"$top/p$p/f$i"; done
    done
  done
  mkdir -p .teleflock-pruning.stray.0badc0de && printf "mine, only named like a folder set aside\n" >.teleflock-pruning.stray.0badc0de/keep.txt
  cd "$wt/notes" && printf "%s\n" "- the only change in this worktree" >>.teleflock-pruning.notes/todo.md
' >"$logs/repos.log" 2>&1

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
if "$run" "$lab" -- env -u PI_CODING_AGENT_DIR herdr --session "$session" integration install omp >"$logs/herdr-integration.log" 2>&1; then
  cp "$root/home/.omp/agent/extensions/herdr-omp-agent-state.ts" "$agent/extensions/"
else
  echo "setup: herdr integration install omp failed (see $logs/herdr-integration.log)" >&2
fi
# The repository's main checkout in a workspace: how hostd's Cleanup finds the repository.
"$run" "$lab" -- herdr --session "$session" workspace create --cwd "$src/app" --label app --no-focus >"$logs/ws-app.json"
start mock "$logs/mock.out" env "MOCK_LOG=$logs/mock.jsonl" "MOCK_PORT=$mock_port" bun "$here/mock.ts"
wait_for "mock (127.0.0.1:$mock_port)" 20 port_busy "$mock_port"
touch "$logs/mock.jsonl"
start hostd "$logs/hostd.stderr" env TF_HOSTD_PRUNE_PAUSE_MS=40 "$hostd" --relay-port "$relay" daemon
wait_for "tf-hostd daemon" 30 test -S "$home/run/hostd.sock"

cat >"$root/lab.env" <<EOF
ROOT=$root
HOSTD=$hostd
SESSION=$session
RELAY_PORT=$relay
HOSTD_HOME=$home
LOGS=$logs
SRC=$src
MOCK_LOG=$logs/mock.jsonl
EOF
echo "lab $lab ready: $("$hostd" --version); omp $("$run" "$lab" -- omp --version 2>/dev/null | head -1); worktrees: $(ls "$src/app-wt" | tr '\n' ' ')"
