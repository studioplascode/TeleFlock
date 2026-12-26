#!/usr/bin/env bash
# Host update lab: this app meets a host that still runs an earlier release's tf-hostd, over a phone's
# connection. The f5 lab's stack (herdr, real omp, a mock model) with the earlier tf-hostd installed and
# running, an sshd whose sessions stay in the lab, a slow link in front of it (link.ts) and a tf-devserver
# that has a newer tf-hostd to bring. drive.ts plays the app: work goes on through the earlier tf-hostd while
# the new one is on its way, a break costs nothing, and the new one takes over.
#
# Usage: scripts/lab/hostupdate/setup.sh --old BIN --new BIN --devserver BIN --ui DIR [--up KB/s] [--down KB/s] [--delay MS] [--fresh] [<lab>]
#   --old BIN        the earlier release's tf-hostd (0.10.0 or later: what an older one can't do, no lab shows)
#   --new BIN        the tf-hostd --devserver belongs to, same version; a release build
#                    (target/hostd-dist/<triple>/tf-hostd), or the upload is not the size users get
#   --devserver BIN  tf-devserver of the working tree
#   --ui DIR         a built UI (`bunx vite build --outDir DIR`)
#   --up, --down, --delay  the link (default 100 KB/s up, 400 KB/s down, 40 ms one way)
#   --fresh          stop the lab and delete its directory first
#   <lab>            f5-<name> (default f5-update)
# Writes /tmp/tf-lab-<lab>/lab.env for drive.ts. Stop with scripts/lab/stop <lab> --purge.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
old="" new="" devserver="" ui="" up=100 down=400 delay=40 fresh=0
while [ $# -gt 0 ]; do
  case "$1" in
    --old) old="$2"; shift 2 ;;
    --new) new="$2"; shift 2 ;;
    --devserver) devserver="$2"; shift 2 ;;
    --ui) ui="$2"; shift 2 ;;
    --up) up="$2"; shift 2 ;;
    --down) down="$2"; shift 2 ;;
    --delay) delay="$2"; shift 2 ;;
    --fresh) fresh=1; shift ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --*) echo "setup: unknown option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
lab="${1:-f5-update}"
for b in "$old" "$new" "$devserver"; do [ -x "$b" ] || { echo "setup: --old, --new and --devserver name a binary each" >&2; exit 66; }; done
[ -f "$ui/index.html" ] || { echo "setup: no built UI in ${ui:-(--ui)}" >&2; exit 66; }
[ -x /usr/sbin/sshd ] || { echo "setup: needs /usr/sbin/sshd" >&2; exit 69; }

root="/tmp/tf-lab-$lab"
relay=47990 dev_port=7493 ssh_port=7494 link_port=7495 control_port=7496
[ "$fresh" = 0 ] || "$repo/scripts/lab/stop" "$lab" --purge >/dev/null
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in $dev_port $ssh_port $link_port $control_port; do
  if port_busy "$p"; then echo "setup: 127.0.0.1:$p is taken" >&2; exit 69; fi
done

"$run" "$lab" -- true
home="$root/teleflock"
mkdir -p "$home/bin" "$root/pinned" "$root/ssh" "$root/devserver"
chmod 700 "$root/ssh" "$root/devserver"
cp "$new" "$root/pinned/tf-hostd"
cp "$devserver" "$root/pinned/tf-devserver"
# Installed as the earlier app left it: the binary and its checksum.
cp "$old" "$home/bin/tf-hostd"
sha256sum "$home/bin/tf-hostd" | cut -d' ' -f1 >"$home/bin/tf-hostd.sha256"

"$here/../f5/setup.sh" --hostd "$home/bin/tf-hostd" "$lab" "$relay" >/dev/null
logs="$root/logs"

ssh="$root/ssh"
for k in host device; do [ -f "$ssh/$k" ] || ssh-keygen -q -t ed25519 -N '' -C "$lab $k" -f "$ssh/$k"; done
cp "$ssh/device.pub" "$ssh/authorized_keys"
"$run" "$lab" --print-env >"$ssh/env"
# Whatever account sshd signs in, its commands run in the lab: the lab's HOME, tf-hostd home and herdr.
cat >"$ssh/session" <<EOF
#!/bin/bash
mapfile -t vars <"$ssh/env"
cd "$root/home"
exec env -i "\${vars[@]}" bash -c "\$SSH_ORIGINAL_COMMAND"
EOF
chmod 700 "$ssh/session"
cat >"$ssh/sshd_config" <<EOF
ListenAddress 127.0.0.1
Port $ssh_port
HostKey $ssh/host
PidFile none
AuthorizedKeysFile $ssh/authorized_keys
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
PermitRootLogin yes
AllowTcpForwarding yes
X11Forwarding no
ForceCommand $ssh/session
EOF

start() { # <name> <command…>
  local name="$1"
  shift
  setsid nohup "$run" "$lab" -- "$@" >"$logs/$name.log" 2>&1 </dev/null &
  echo $! >"$logs/$name.pid"
}
wait_for() { # <what> <port>
  for _ in $(seq 1 80); do port_busy "$2" && return 0; sleep 0.25; done
  echo "setup: $1 did not come up (see $logs)" >&2
  return 1
}
# sshd renames itself, and scripts/lab/stop would not know it: it finds the shell around it.
start sshd bash -c '/usr/sbin/sshd -D -e -f "$0"; exit $?' "$ssh/sshd_config"
wait_for sshd "$ssh_port"
start link bun "$here/link.ts" --listen "$link_port" --to "$ssh_port" --control "$control_port" --up "$up" --down "$down" --delay "$delay"
wait_for "the link" "$control_port"
token="$("$repo/scripts/lab/token" "$root/devserver.token")"
start devserver "$root/pinned/tf-devserver" --bind "127.0.0.1:$dev_port" --data-dir "$root/devserver" \
  --hostd-bin "$root/pinned/tf-hostd" --static "$(readlink -f "$ui")" --token-file "$root/devserver.token"
wait_for tf-devserver "$dev_port"

cat >>"$root/lab.env" <<EOF
URL=http://127.0.0.1:$dev_port/?token=$token
WS=ws://127.0.0.1:$dev_port/ws?token=$token
LINK=http://127.0.0.1:$control_port
LINK_PORT=$link_port
SSH_USER=$(id -un)
SSH_KEY=$ssh/device
OLD=$("$old" --version | cut -d' ' -f2)
NEW=$("$new" --version | cut -d' ' -f2)
EOF
echo "lab $lab ready: the host runs tf-hostd $("$old" --version | cut -d' ' -f2), the app brings $("$new" --version | cut -d' ' -f2) at $up KB/s"
echo "drive:   scripts/lab/run $lab -- bun $here/drive.ts --lab-env $root/lab.env"
echo "page:    http://127.0.0.1:$dev_port/?token=$token (after drive.ts added the host)"
echo "stop:    scripts/lab/stop $lab --purge"
