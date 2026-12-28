#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp install-linux.sh "$tmp"
cd "$tmp"
export HOME="$tmp/home"
target="$HOME/.local/opt/betterrail"
link="$HOME/.local/bin/betterrail"
mkdir -p "$target" "$(dirname "$link")"
printf 'preserve' > "$target/notes"
printf 'old' > "$target/betterrail"
ln -s "$target/betterrail" "$link"
printf '#!/bin/sh\necho updated\n' > betterrail
sha256sum betterrail > SHA256SUMS
bash install-linux.sh --desktop-only
test "$("$link")" = updated
test "$(cat "$HOME"/.local/opt/betterrail.backup.*/betterrail/notes)" = preserve
test "$(cat "$HOME"/.local/opt/betterrail.backup.*/betterrail/betterrail)" = old
test -f "$target"
test ! -L "$target"
unlink "$link"
mkdir "$link"
touch "$link/data"
bash install-linux.sh --desktop-only
test -f "$HOME"/.local/bin/betterrail.backup.*/betterrail/data
test "$("$link")" = updated
bash install-linux.sh --desktop-only
test "$(readlink "$link")" = "$target"
printf 'invalid' >betterrail
if bash install-linux.sh --desktop-only; then exit 1; fi
test "$("$link")" = updated
echo "Desktop migration and checksum tests passed"
