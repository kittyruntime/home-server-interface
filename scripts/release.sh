#!/usr/bin/env bash
# Usage: scripts/release.sh <version>
# Example: scripts/release.sh 1.10.0
#
# Bumps package.json, updates CHANGELOG.md, commits, tags, and pushes:
# which triggers the release workflow on GitHub Actions.
#
# Releases are signed (scripts/sign-release.sh, run by the workflow) with an
# ed25519 key whose private half is the repository secret HSI_RELEASE_SIGNING_KEY.
# One-time setup by the maintainer, until the real key replaces the development one:
#   1. openssl genpkey -algorithm ed25519 -out release-signing.key
#      openssl pkey -in release-signing.key -pubout -out scripts/release-signing.pub
#   2. gh secret set HSI_RELEASE_SIGNING_KEY < release-signing.key
#   3. copy the public key to apps/root-worker/release-signing.pub and into the
#      RELEASE_SIGNING_PUB heredoc of scripts/install.sh (a test keeps the three
#      identical). Leave the dev key fingerprints as they are: they name the
#      development key, which never changes, so it stays refused
#   4. store release-signing.key offline (password manager, hardware token), then
#      delete the local copy
# The workflow refuses to publish while scripts/release-signing.pub is the
# development key.
#
# Key rotation: ship the new public key (the three copies) in a release signed by
# the old key, then switch the secret. Installations update through the old key's
# release and trust the new key from then on.
set -euo pipefail

REPO="kittyruntime/home-server-interface"

# ── Args ──────────────────────────────────────────────────────────────────────

VERSION="${1:-}"
if [[ -z "$VERSION" ]]; then
  echo "Usage: $0 <version>  (e.g. $0 1.10.0)" >&2
  exit 1
fi
VERSION="${VERSION#v}"   # strip leading 'v' if supplied
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid semantic version: $VERSION" >&2
  exit 1
fi
TAG="v$VERSION"
DATE=$(date +%Y-%m-%d)

# ── Pre-flight ─────────────────────────────────────────────────────────────────

cd "$(git rev-parse --show-toplevel)"

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree is dirty: commit or stash changes first." >&2
  exit 1
fi

BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [[ "$BRANCH" != "main" ]]; then
  echo "Must be on 'main' (currently on '$BRANCH')." >&2
  exit 1
fi

if git rev-parse "$TAG" &>/dev/null; then
  echo "Tag $TAG already exists." >&2
  exit 1
fi

echo "Running release verification..."
pnpm verify

# ── Validate [Unreleased] has content ─────────────────────────────────────────

UNRELEASED=$(awk '/^## \[Unreleased\]/{found=1; next} found && /^## \[/{exit} found{print}' CHANGELOG.md | sed '/^[[:space:]]*$/d')
if [[ -z "$UNRELEASED" ]]; then
  echo "[Unreleased] section in CHANGELOG.md is empty: add your changes before releasing." >&2
  exit 1
fi

# ── Update package.json ────────────────────────────────────────────────────────

python3 - "$VERSION" <<'PY'
import sys, json, pathlib
v = sys.argv[1]
p = pathlib.Path("package.json")
data = json.loads(p.read_text())
data["version"] = v
p.write_text(json.dumps(data, indent=2) + "\n")
PY

# ── Raise the oldest catalog this release accepts ─────────────────────────────
# A replayed older catalog never applies (packages/app-catalog/src/remote.ts):
# the floor becomes the version published now. Kept as is when it cannot be read.

CATALOG_URL=$(sed -n "s/^export const CATALOG_URL = '\(.*\)'$/\1/p" packages/app-catalog/src/signing.ts)
if CATALOG_VERSION=$(curl -fsSL --retry 4 --retry-all-errors --max-time 30 "$CATALOG_URL" \
    | python3 -c 'import json,sys; print(int(json.load(sys.stdin)["version"]))' 2>/dev/null); then
  python3 - "$CATALOG_VERSION" <<'PY'
import re, sys, pathlib
v = int(sys.argv[1])
p = pathlib.Path("packages/app-catalog/src/remote.ts")
text = p.read_text()
m = re.search(r"export const MIN_CATALOG_VERSION = (\d+)", text)
if not m:
    sys.exit("MIN_CATALOG_VERSION not found in remote.ts")
if v > int(m.group(1)):
    p.write_text(text.replace(m.group(0), f"export const MIN_CATALOG_VERSION = {v}", 1))
    print(f"Catalog floor raised to {v}")
else:
    print(f"Catalog floor kept at {m.group(1)}")
PY
else
  echo "Could not read the published catalog: the catalog floor stays as it is." >&2
fi

# ── Update CHANGELOG.md ────────────────────────────────────────────────────────

python3 - "$VERSION" "$DATE" "$REPO" "$TAG" <<'PY'
import sys, re, pathlib

version, date, repo, tag = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

p = pathlib.Path("CHANGELOG.md")
text = p.read_text()

# Extract previous tag from the existing [Unreleased] link
m = re.search(
    r'\[Unreleased\]: https://github\.com/[^/]+/[^/]+/compare/(v[\d.]+)\.\.\.HEAD',
    text,
)
if m:
    prev_tag = m.group(1)
    new_version_link = f"[{version}]: https://github.com/{repo}/compare/{prev_tag}...{tag}"
else:
    new_version_link = f"[{version}]: https://github.com/{repo}/releases/tag/{tag}"

# 1. Rename ## [Unreleased] → ## [VERSION] - DATE, insert fresh ## [Unreleased] above
text = text.replace(
    "## [Unreleased]",
    f"## [Unreleased]\n\n## [{version}] - {date}",
    1,
)

# 2. Update the [Unreleased] comparison link
text = re.sub(
    r'\[Unreleased\]: https://github\.com/\S+/compare/\S+\.\.\.HEAD',
    f'[Unreleased]: https://github.com/{repo}/compare/{tag}...HEAD',
    text,
)

# 3. Insert the new version link right after [Unreleased] link
text = re.sub(
    r'(\[Unreleased\]: [^\n]+\n)',
    lambda mo: mo.group(0) + new_version_link + "\n",
    text,
    count=1,
)

p.write_text(text)
print(f"CHANGELOG.md updated for {tag}")
PY

# ── Commit, tag, push ──────────────────────────────────────────────────────────

git add package.json CHANGELOG.md packages/app-catalog/src/remote.ts
git commit -m "chore: bump version to $TAG"
git tag -a "$TAG" -m "Release $TAG"

git push origin main
git push origin "$TAG"

echo ""
echo "✓ $TAG pushed, release workflow running at:"
echo "  https://github.com/$REPO/actions"
