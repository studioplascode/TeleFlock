#!/usr/bin/env bash
# Cleanup lab for a group's "Delete all" (architecture §3.17 "Delete all"): inside scripts/lab/run
# cleanupall, a scratch repository with a bare remote and a linked worktree in every state: uncommitted
# changes and files git ignores (.env.local, node_modules/), a commit not pushed, a detached HEAD with a
# commit on no branch, a locked one, one whose folder is gone, one opened as a herdr worktree workspace
# whose pane runs a stand-in agent (a shell that reports itself to herdr as a working omp: no model, no
# credentials) beside a shell, and one that gets a commit after the plan. deleteall.ts then plays the
# app's Delete all against a lab tf-hostd.
#
# Usage: scripts/lab/cleanup/deleteall.sh [--hostd BIN] [--fresh]
#   --hostd BIN   the tf-hostd to run (default $CARGO_TARGET_DIR/debug/tf-hostd, else target/debug/tf-hostd)
#   --fresh       stop the lab and delete /tmp/tf-lab-cleanupall first
# Then: scripts/lab/run cleanupall -- bun scripts/lab/cleanup/deleteall.ts
# Stop: scripts/lab/stop cleanupall --purge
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
    *) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64 ;;
  esac
done
hostd="$(readlink -f "$hostd")"
[ -x "$hostd" ] || { echo "setup: no tf-hostd at $hostd" >&2; exit 66; }
lab=cleanupall
root="/tmp/tf-lab-$lab"
session="tf-lab-$lab"
if [ "$fresh" = 1 ]; then "$repo/scripts/lab/stop" "$lab" --purge >/dev/null || true; fi

"$run" "$lab" -- true
src="$root/home/src"
mkdir -p "$src" "$root/logs" "$root/pinned"
# A pinned copy: a rebuild mid-run must not swap the binary under the lab.
cp "$hostd" "$root/pinned/tf-hostd.tmp" && mv "$root/pinned/tf-hostd.tmp" "$root/pinned/tf-hostd"

TF_LAB_CWD="$src" "$run" "$lab" -- bash -c '
  set -e
  g() { git -c user.name=lab -c user.email=lab@example.invalid "$@"; }
  git init -q --bare proj.git
  git init -q -b main proj
  cd proj
  printf ".env.local\nnode_modules/\n" >.gitignore
  echo "# proj" >README.md
  git add -A
  g commit -qm init
  git remote add origin "$(cd .. && pwd)/proj.git"
  git push -q -u origin main
  wt="$(cd .. && pwd)/proj-wt"
  git worktree add -q -b da/dirty "$wt/dirty" main
  (cd "$wt/dirty" && echo changed >>README.md && echo new >new.txt && echo SECRET=1 >.env.local && mkdir -p node_modules/pkg && echo x >node_modules/pkg/index.js)
  git worktree add -q -b da/ahead "$wt/ahead" main
  (cd "$wt/ahead" && git push -q -u origin da/ahead && echo b >b.txt && git add b.txt && g commit -qm "not pushed")
  git worktree add -q --detach "$wt/det" main
  (cd "$wt/det" && echo y >lone.txt && git add lone.txt && g commit -qm "on no branch")
  git worktree add -q -b da/locked "$wt/locked" main
  git worktree lock --reason "lab disk" "$wt/locked"
  git worktree add -q -b da/gone "$wt/gone" main
  rm -rf "$wt/gone"
  git worktree add -q -b da/agent "$wt/agent" main
  git worktree add -q -b da/changed "$wt/changed" main
' >"$root/logs/repos.log" 2>&1

# The stand-in agent: tells herdr its pane runs a working omp (as omp's herdr integration does), notes
# its pid, then waits in front of the shell until its pane is closed.
cat >"$root/fake-agent.sh" <<EOF
#!/usr/bin/env bash
echo \$\$ >"$root/logs/fake-agent.pid"
herdr pane report-agent --source lab --agent omp --state working "\$HERDR_PANE_ID"
exec sleep 100000
EOF
chmod +x "$root/fake-agent.sh"

setsid nohup "$run" "$lab" -- herdr --session "$session" server >"$root/logs/herdr.log" 2>&1 </dev/null &
for _ in $(seq 1 120); do
  "$run" "$lab" -- herdr --session "$session" status server 2>/dev/null | grep -q 'status: running' && break
  sleep 0.25
done
h() { "$run" "$lab" -- herdr --session "$session" "$@"; }
h workspace create --cwd "$src/proj" --label proj --no-focus >"$root/logs/ws-proj.json"
h worktree open --cwd "$src/proj" --path "$src/proj-wt/agent" --label agent --no-focus >"$root/logs/ws-agent.json"
pane="$(h pane list | grep -o '"pane_id":"[^"]*"' | cut -d'"' -f4 | while read -r p; do
  h pane get "$p" | grep -q "proj-wt/agent" && echo "$p"
done | head -n1)"
[ -n "$pane" ] || { echo "setup: no pane in the agent worktree's workspace (see $root/logs/ws-agent.json)" >&2; exit 1; }
h pane run "$pane" "$root/fake-agent.sh" >/dev/null
for _ in $(seq 1 40); do [ -s "$root/logs/fake-agent.pid" ] && break; sleep 0.25; done
# A shell beside it keeps the workspace open once the agent's pane closed: the worktree then goes
# through herdr (`worktree.remove` of that workspace), which closes the workspace.
h pane split "$pane" --direction right --cwd "$src/proj-wt/agent" >/dev/null

cat >"$root/lab.env" <<EOF
HOSTD=$root/pinned/tf-hostd
SESSION=$session
RELAY_PORT=47786
HOSTD_HOME=$root/teleflock
LOGS=$root/logs
SRC=$src
AGENT_PANE=$pane
EOF
echo "lab $lab ready: $(ls -d "$src"/proj-wt/* | wc -l) worktree folders in $src/proj-wt; agent pane $pane; env $root/lab.env"
