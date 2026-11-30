#!/usr/bin/env bash
# Tests install_rclone from scripts/install.sh without touching the network:
# the release is served from a temp dir through a file:// URL.
set -uo pipefail

if [[ "$(uname -m)" != "x86_64" ]]; then
  echo "SKIP rclone-download test: needs x86_64"
  exit 0
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

warn() { echo "WARN $*"; }
sed -n '/^RCLONE_VERSION=/,/^}/p' "$ROOT/scripts/install.sh" > "$TMP/func.sh"
if ! grep -q '^install_rclone()' "$TMP/func.sh"; then
  echo "FAIL install_rclone not found in scripts/install.sh"
  exit 1
fi
VERSION="$(sed -n 's/^RCLONE_VERSION="\(.*\)"$/\1/p' "$TMP/func.sh")"

# Fake release: a script that reports the pinned version, zipped like upstream.
NAME="rclone-v${VERSION}-linux-amd64"
SRC="$TMP/src/v${VERSION}"
mkdir -p "$SRC" "$TMP/build/$NAME"
printf '#!/bin/sh\necho "rclone v%s"\necho "- os/version: debian"\n' "$VERSION" > "$TMP/build/$NAME/rclone"
chmod +x "$TMP/build/$NAME/rclone"
python3 -I -c 'import sys, zipfile, os
z = zipfile.ZipFile(sys.argv[1], "w")
os.chdir(sys.argv[2])
z.write(sys.argv[3] + "/rclone")
z.close()' "$SRC/$NAME.zip" "$TMP/build" "$NAME"
GOOD_SUM="$(sha256sum "$SRC/$NAME.zip" | cut -d' ' -f1)"

export RCLONE_URL_BASE="file://$TMP/src"
export RCLONE_DEST="$TMP/dest/rclone"
FAILED=0
check() { if ! eval "$2"; then echo "FAIL $1"; FAILED=1; else echo "ok   $1"; fi; }

# shellcheck disable=SC1091
source "$TMP/func.sh"

# 1. Wrong checksum (the pinned value does not match the fake file).
out="$(install_rclone)"; rc=$?
check "wrong checksum returns 1" '[[ $rc -eq 1 ]]'
check "wrong checksum reports a mismatch" '[[ "$out" == *"does not match"* ]]'
check "wrong checksum installs nothing" '[[ ! -e "$RCLONE_DEST" ]]'

# 2. Right checksum.
RCLONE_SHA256_amd64="$GOOD_SUM"
out="$(install_rclone)"; rc=$?
check "right checksum returns 0" '[[ $rc -eq 0 ]]'
check "right checksum installs an executable" '[[ -x "$RCLONE_DEST" ]]'

# 3. Same version again: no download needed.
rm -rf "$TMP/src"
out="$(install_rclone)"; rc=$?
check "already installed returns 0 without downloading" '[[ $rc -eq 0 && -z "$out" ]]'

exit $FAILED
