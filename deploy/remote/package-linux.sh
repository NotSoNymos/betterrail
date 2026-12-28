#!/usr/bin/env bash
set -euo pipefail
binary=$(realpath "$1")
license=$(realpath "$2")
archive=$(realpath -m "$3")
cd -- "$(dirname -- "$0")"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/remote"
install -m755 "$binary" "$stage/betterrail"
install -m644 "$license" "$stage/LICENSE"
install -m755 install-linux.sh "$stage/"
install -m644 access.mjs approval.mjs gateway.mjs mobile.mjs panel.mjs remote.mjs scan.mjs security.mjs tunnel.mjs panel.html panel.css panel.js scan.html package*.json betterrail-remote.{service,socket} README.md install-service.sh "$stage/remote/"
cd "$stage"
npm ci --prefix remote --ignore-scripts --omit=dev --no-audit --no-fund
find betterrail LICENSE remote install-linux.sh -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
tar -czf "$archive" betterrail LICENSE install-linux.sh remote SHA256SUMS
