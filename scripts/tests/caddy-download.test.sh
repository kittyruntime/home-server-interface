#!/usr/bin/env bash
# Tests install_caddy from scripts/install.sh without touching the network:
# the release is served from a temp dir through a file:// URL.
set -uo pipefail

if [[ "$(uname -m)" != "x86_64" ]]; then
  echo "SKIP caddy-download test: needs x86_64"
  exit 0
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

warn() { echo "WARN $*"; }
CURL_RETRY=()
sed -n '/^CADDY_VERSION=/,/^}/p' "$ROOT/scripts/install.sh" > "$TMP/func.sh"
if ! grep -q '^install_caddy()' "$TMP/func.sh"; then
  echo "FAIL install_caddy not found in scripts/install.sh"
  exit 1
fi
# shellcheck disable=SC1091
source "$TMP/func.sh"
V="$CADDY_VERSION"

# Fake release: a script that reports the pinned version, packed like upstream.
SRC="$TMP/src/v$V"
mkdir -p "$SRC" "$TMP/pack"
printf '#!/bin/sh\necho "v%s h1:fake"\n' "$V" > "$TMP/pack/caddy"
chmod +x "$TMP/pack/caddy"
printf 'license\n' > "$TMP/pack/LICENSE"
tar -czf "$SRC/caddy_${V}_linux_amd64.tar.gz" -C "$TMP/pack" LICENSE caddy
GOOD_SUM="$(sha256sum "$SRC/caddy_${V}_linux_amd64.tar.gz" | cut -d' ' -f1)"

export CADDY_URL_BASE="file://$TMP/src"
export CADDY_DEST="$TMP/dest/caddy"
FAILED=0
check() { if ! eval "$2"; then echo "FAIL $1"; FAILED=1; else echo "ok   $1"; fi; }

# 1. Wrong checksum (the pinned value does not match the fake file).
out="$(install_caddy)"; rc=$?
check "wrong checksum returns 1" '[[ $rc -eq 1 ]]'
check "wrong checksum reports a mismatch" '[[ "$out" == *"does not match"* ]]'
check "wrong checksum installs nothing" '[[ ! -e "$CADDY_DEST" ]]'

# 2. Right checksum.
CADDY_SHA256_amd64="$GOOD_SUM"
out="$(install_caddy)"; rc=$?
check "right checksum returns 0" '[[ $rc -eq 0 ]]'
check "right checksum installs the pinned version" '[[ "$("$CADDY_DEST" version)" == "v$V "* ]]'

# 3. Same version again: no download needed.
mv "$TMP/src" "$TMP/src.off"
out="$(install_caddy)"; rc=$?
check "already installed returns 0 without downloading" '[[ $rc -eq 0 && -z "$out" ]]'

# 4. Another version installed and the download fails.
printf '#!/bin/sh\necho "v2.0.0 h1:old"\n' > "$CADDY_DEST"
out="$(install_caddy)"; rc=$?
check "failed download returns 1" '[[ $rc -eq 1 ]]'
check "failed download says so" '[[ "$out" == *"Could not download"* ]]'

exit $FAILED
