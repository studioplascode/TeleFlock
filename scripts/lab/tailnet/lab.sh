#!/usr/bin/env bash
# Tailscale in TeleFlock, end to end (crates/tf-transport/tests/tailnet_lab.rs): a real Headscale
# (pinned release, checksum verified) with its embedded DERP and STUN on loopback, a second tsnet
# node (labpeer, crates/tf-transport/tailnet/labpeer) that forwards its tailnet port 22 to the
# in-process test SSH server, and tf-transport's EmbeddedNode signing in with a pre-auth key, with
# a rejected key and through the interactive URL (approved with `headscale auth register`),
# resolving, dialing, running SSH and signing out. Everything runs inside scripts/lab/run tailnet,
# from copies of the binaries in /tmp/tf-lab-tailnet/bin (a shared target dir can change under a
# running lab). No real Tailscale account or tailnet is involved.
#
# Usage: scripts/lab/tailnet/lab.sh [--keep] [--test-bin BIN]
#   --keep          leave Headscale running afterwards
#   --test-bin BIN  run this tailnet_lab test binary instead of building one (cargo test -p
#                   tf-transport --features tailnet --test tailnet_lab --no-run)
# Env:   CARGO_TARGET_DIR (where the test binary is built), HEADSCALE_PORT (default 18911; +1 metrics,
#        +2 gRPC, +3 STUN)
# Logs:  /tmp/tf-lab-tailnet/logs (headscale.log, test.log) and /tmp/tf-lab-tailnet/state/labpeer.log.
# Stop:  scripts/lab/stop tailnet [--purge]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
run="$repo/scripts/lab/run"
root=/tmp/tf-lab-tailnet
keep=0
test_bin=
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) keep=1; shift ;;
    --test-bin) test_bin="$(readlink -f "$2")"; shift 2 ;;
    *) echo "lab.sh: unknown argument $1" >&2; exit 64 ;;
  esac
done

HEADSCALE_VERSION=0.29.8
HEADSCALE_SHA256=4f55dc066924bdc234a4b300c7330df4fbd89d42ba180176b6335d4a3c19759b
port="${HEADSCALE_PORT:-18911}"
control="http://127.0.0.1:$port"

log() { printf '\033[1;35m[tailnet-lab]\033[0m %s\n' "$*"; }

"$repo/scripts/lab/stop" tailnet --purge >/dev/null 2>&1 || true
mkdir -p "$root/bin" "$root/logs" "$root/state" "$root/headscale"

# Builds (outside the lab), then copies into the lab.
log "libtf_tailnet (linux-amd64)"
"$repo/scripts/build-tailnet.sh" linux
cp "$repo/target/android-tailnet/linux-amd64/libtf_tailnet.so" "$root/bin/"
log "labpeer"
(
  export GOPATH="$repo/target/android-tailnet/gopath" GOMODCACHE="$repo/target/android-tailnet/gomodcache" \
    GOCACHE="$repo/target/android-tailnet/gocache" GOTOOLCHAIN=local GOFLAGS=-modcacherw
  # Without logtail: a default tsnet build uploads its logs to log.tailscale.com.
  cd "$repo/crates/tf-transport/tailnet" &&
    "$repo/target/android-tailnet/go/bin/go" build -trimpath -tags ts_omit_logtail,ts_omit_netlog -o "$root/bin/labpeer" ./labpeer
)
if [ -z "$test_bin" ]; then
  log "tailnet_lab test binary"
  test_bin="$(cd "$repo" && cargo test -p tf-transport --features tailnet --test tailnet_lab --no-run --message-format=json |
    jq -r 'select(.profile.test == true and .target.name == "tailnet_lab") | .executable')"
fi
[ -x "$test_bin" ] || { echo "no tailnet_lab test binary" >&2; exit 1; }
cp "$test_bin" "$root/bin/tailnet_lab"
log "test binary from $test_bin ($(stat -c %y "$test_bin"))"

hs_dl="$repo/target/android-tailnet/headscale/headscale_${HEADSCALE_VERSION}_linux_amd64"
if ! echo "$HEADSCALE_SHA256  $hs_dl" | sha256sum -c - >/dev/null 2>&1; then
  log "downloading Headscale $HEADSCALE_VERSION"
  mkdir -p "$(dirname "$hs_dl")"
  curl -fsSL -o "$hs_dl" "https://github.com/juanfont/headscale/releases/download/v$HEADSCALE_VERSION/headscale_${HEADSCALE_VERSION}_linux_amd64"
  echo "$HEADSCALE_SHA256  $hs_dl" | sha256sum -c - >/dev/null
fi
install -m 755 "$hs_dl" "$root/bin/headscale"

cfg="$root/headscale/config.yaml"
cat >"$cfg" <<EOF
server_url: $control
listen_addr: 127.0.0.1:$port
metrics_listen_addr: 127.0.0.1:$((port + 1))
grpc_listen_addr: 127.0.0.1:$((port + 2))
noise:
  private_key_path: $root/headscale/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
derp:
  server:
    enabled: true
    region_id: 999
    region_code: lab
    region_name: Lab DERP
    stun_listen_addr: 127.0.0.1:$((port + 3))
    private_key_path: $root/headscale/derp_server_private.key
    automatically_add_embedded_derp_region: true
    ipv4: 127.0.0.1
  urls: []
  auto_update_enabled: false
disable_check_updates: true
node:
  expiry: 2160h
database:
  type: sqlite
  sqlite:
    path: $root/headscale/db.sqlite
log:
  level: info
dns:
  magic_dns: true
  base_domain: tailnet.lab
  override_local_dns: false
  nameservers:
    global: []
unix_socket: $root/headscale/headscale.sock
unix_socket_permission: "0770"
EOF
hs=("$root/bin/headscale" -c "$cfg")

log "starting Headscale $HEADSCALE_VERSION at $control"
nohup "$run" tailnet -- "${hs[@]}" serve >"$root/logs/headscale.log" 2>&1 &
for _ in $(seq 100); do
  curl -fsS "$control/health" >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fsS "$control/health" >/dev/null || { tail -20 "$root/logs/headscale.log" >&2; exit 1; }

"$run" tailnet -- "${hs[@]}" users create lab >/dev/null
user_id="$("$run" tailnet -- "${hs[@]}" users list -o json | jq -r '.[] | select(.name == "lab") | .id')"
auth_key="$("$run" tailnet -- "${hs[@]}" preauthkeys create -u "$user_id" --reusable -e 1h -o json | jq -r .key)"
[ -n "$auth_key" ] && [ "$auth_key" != null ] || { echo "no pre-auth key" >&2; exit 1; }

log "running the lab test (log: $root/logs/test.log)"
# TS_DEBUG_USE_DERP_HTTP: the embedded DERP is plain HTTP on the control port.
set +e
"$run" tailnet -- env RUST_BACKTRACE=1 TS_DEBUG_USE_DERP_HTTP=1 TF_TAILNET_LIB="$root/bin/libtf_tailnet.so" \
  TF_TAILNET_LAB_CONTROL="$control" TF_TAILNET_LAB_AUTHKEY="$auth_key" TF_TAILNET_LAB_HEADSCALE="${hs[*]}" \
  TF_TAILNET_LAB_LABPEER="$root/bin/labpeer" TF_TAILNET_LAB_DIR="$root/state" \
  "$root/bin/tailnet_lab" --ignored --nocapture --test-threads=1 2>&1 | tee "$root/logs/test.log"
status="${PIPESTATUS[0]}"
set -e

if [ "$keep" = 1 ]; then
  log "Headscale keeps running: ${hs[*]} …; stop with scripts/lab/stop tailnet"
else
  "$repo/scripts/lab/stop" tailnet >/dev/null
fi
exit "$status"
