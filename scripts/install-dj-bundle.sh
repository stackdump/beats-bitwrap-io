#!/usr/bin/env bash
# Install the PRIVATE DJ bundle (engine wasm + JS shell) from djweb-vevr-se into public/dj/.
# The bundle is never committed here. Usage: scripts/install-dj-bundle.sh [path-to-djweb-vevr-se]
#   (default ../djweb-vevr-se, i.e. a sibling checkout; builds it first if dist/ is missing)
set -euo pipefail
cd "$(dirname "$0")/.."
SRC="${1:-../djweb-vevr-se}"
[ -d "$SRC/dist/engine" ] || "$SRC/scripts/build-wasm.sh"
rm -rf public/dj && mkdir -p public/dj
cp -r "$SRC"/dist/. public/dj/
echo "installed $(du -sh public/dj | cut -f1) into public/dj (gitignored; Go embed build: re-run make build after this)"
