#!/usr/bin/env bash
# Builds libtf_tailnet, the embedded Tailscale node of "Tailscale in TeleFlock": a Go tsnet build
# behind a small C API (crates/tf-transport/tailnet/) that tf-transport's `tailnet` feature loads.
#   android  target/android-tailnet/jniLibs/arm64-v8a/libtf_tailnet.so  (NDK clang, API 24, 16 KB
#            pages, stripped; Gradle packages it from jniLibs/)
#   linux    target/android-tailnet/linux-amd64/libtf_tailnet.so       (tf-transport's tests)
# The C header goes to target/android-tailnet/include/. A target whose inputs (sources, go.sum,
# Go, compiler, flags, this script) did not change is skipped. Prints the sizes.
#
# Usage: scripts/build-tailnet.sh [android|linux ...]   (default: both)
# Env:   GO_VERSION   Go to build with (default 1.27.5). Taken from target/android-tailnet/go or
#                     PATH when the version matches, else installed to target/android-tailnet/go
#                     (linux x86_64, checksum verified).
#        NDK_HOME     Android NDK r29 (android; /root/.teleflock-android-env sets it, docs/build.md §4)
#        GOMODCACHE, GOCACHE  default to target/android-tailnet/{gomodcache,gocache}
#        TF_TAILNET_FORCE=1   rebuild even when up to date
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/target/android-tailnet"
SRC="$ROOT/crates/tf-transport/tailnet"
GO_VERSION="${GO_VERSION:-1.27.5}"
GO_SHA256_1_27_5_linux_amd64="174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91"
ANDROID_API=24 # the app's minSdk

# Features tsnet would link that TeleFlock does not use (tailscale.com/feature/featuretags). It
# keeps netstack, ipnbus (status), nattraversal and udptransport (direct paths), portmapper,
# bakedroots (LetsEncrypt roots as a fallback), cachenetmap and tailnetlock. Omitting logtail
# also means nothing is ever uploaded to log.tailscale.com.
OMIT=(
  ace acme advertiseexitnode advertiseroutes androidbin androiddns appconnectors aws bird c2n
  captiveportal capture clientmetrics clientupdate cloud conn25 connreject dbus debug
  debugeventbus debugportmapper dns dnsresolvecache doctor drive exitnodehealth gro health
  identityfederation iptables kube linkspeed linuxdnsfight listenrawdisco logtail netlog
  networkmanager oauthkey osrouter outboundproxy peerapiclient peerapiserver portlist posture
  relayserver remoteconfig resolved routecheck runtimemetrics sdnotify serve ssh syspolicy
  taildrop tap tpm tundevstats unixsocketidentity useexitnode useproxy usermetrics useroutes
  wakeonlan webclient
)
TAGS="$(printf 'ts_omit_%s,' "${OMIT[@]}")"
TAGS="${TAGS%,}"

TARGETS=("$@")
[ ${#TARGETS[@]} -eq 0 ] && TARGETS=(android linux)

log() { printf '\033[1;35m[build-tailnet]\033[0m %s\n' "$*"; }

go_matches() { [ -x "$1" ] && [ "$("$1" env GOVERSION 2>/dev/null)" = "go$GO_VERSION" ]; }

ensure_go() {
  if go_matches "$OUT/go/bin/go"; then
    GO="$OUT/go/bin/go"
  elif command -v go >/dev/null && go_matches "$(command -v go)"; then
    GO="$(command -v go)"
  else
    [ "$(uname -sm)" = "Linux x86_64" ] || { echo "install Go $GO_VERSION and put it on PATH" >&2; exit 1; }
    local want_var="GO_SHA256_${GO_VERSION//./_}_linux_amd64"
    [ -n "${!want_var:-}" ] || { echo "no checksum for Go $GO_VERSION in $0" >&2; exit 1; }
    log "installing Go $GO_VERSION to $OUT/go"
    local tmp; tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/go.tgz" "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz"
    echo "${!want_var}  $tmp/go.tgz" | sha256sum -c - >/dev/null
    rm -rf "$OUT/go" && mkdir -p "$OUT" && tar -xzf "$tmp/go.tgz" -C "$OUT" && rm -rf "$tmp"
    GO="$OUT/go/bin/go"
  fi
  export GOPATH="${GOPATH:-$OUT/gopath}" GOMODCACHE="${GOMODCACHE:-$OUT/gomodcache}" GOCACHE="${GOCACHE:-$OUT/gocache}"
  # The exact toolchain above, never one go.mod asks to download; a module cache that `rm -rf`
  # can delete.
  export GOTOOLCHAIN=local GOFLAGS=-modcacherw
}

# Hash of everything a build depends on; the build is skipped when its stamp holds the same.
inputs_hash() { # <target> <cc>
  {
    echo "$1 $GO_VERSION $TAGS $("$2" --version | head -n1)"
    cat "${BASH_SOURCE[0]}"
    find "$SRC" -maxdepth 1 -type f \( -name '*.go' ! -name '*_test.go' -o -name go.mod -o -name go.sum \) -print0 |
      sort -z | xargs -0 cat
  } | sha256sum | cut -d' ' -f1
}

build() { # <target> <out dir> <cc> <ldflags> <env...>
  local target="$1" dir="$2" cc="$3" ldflags="$4"
  shift 4
  local lib="$dir/libtf_tailnet.so" stamp="$dir/.inputs" hash
  hash="$(inputs_hash "$target" "$cc")"
  if [ "${TF_TAILNET_FORCE:-0}" != 1 ] && [ -f "$lib" ] && [ "$(cat "$stamp" 2>/dev/null)" = "$hash" ]; then
    log "$target: up to date"
    return
  fi
  log "$target: go build"
  mkdir -p "$dir" "$OUT/include"
  rm -f "$stamp"
  (cd "$SRC" && env "$@" CGO_ENABLED=1 CC="$cc" "$GO" build -buildmode=c-shared -trimpath -tags "$TAGS" \
    -ldflags "$ldflags" -o "$lib" .)
  mv -f "$dir/libtf_tailnet.h" "$OUT/include/libtf_tailnet.h"
  echo "$hash" >"$stamp"
}

ensure_go
for target in "${TARGETS[@]}"; do
  case "$target" in
    android)
      : "${NDK_HOME:?NDK_HOME not set (docs/build.md §4)}"
      bin="$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
      lib="$OUT/jniLibs/arm64-v8a/libtf_tailnet.so"
      build android "$(dirname "$lib")" "$bin/aarch64-linux-android$ANDROID_API-clang" \
        "-s -w -extldflags=-Wl,-soname,libtf_tailnet.so,-z,max-page-size=16384" GOOS=android GOARCH=arm64
      # Android 15+ devices with 16 KB pages refuse libraries with smaller LOAD alignment.
      if "$bin/llvm-readelf" -lW "$lib" | awk '$1 == "LOAD" && $NF != "0x4000" { bad = 1 } END { exit !bad }'; then
        echo "$lib: a LOAD segment is not 16 KB aligned" >&2
        exit 1
      fi
      ;;
    linux)
      build linux "$OUT/linux-amd64" "${CC:-cc}" "-s -w -extldflags=-Wl,-soname,libtf_tailnet.so" GOOS=linux GOARCH=amd64
      ;;
    *)
      echo "unknown target $target (android, linux)" >&2
      exit 1
      ;;
  esac
done

for lib in "$OUT"/jniLibs/arm64-v8a/libtf_tailnet.so "$OUT"/linux-amd64/libtf_tailnet.so; do
  # `if`, not `&&`: a target that wasn't built must not become the script's exit status.
  if [ -f "$lib" ]; then log "$(numfmt --to=iec --suffix=B "$(stat -c %s "$lib")")  ${lib#"$ROOT"/}"; fi
done
