#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if (( EUID == 0 )); then echo "Run install-linux.sh as your desktop user." >&2; exit 1; fi
if [[ $(uname -sm) != "Linux x86_64" ]]; then echo "Linux x86-64 required." >&2; exit 1; fi
case "${1:-}" in
  ""|--reset-code) ;;
  *) echo "Usage: bash install-linux.sh [--reset-code]" >&2; exit 1;;
esac
sha256sum --quiet -c SHA256SUMS
/usr/bin/node -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22||major===22&&minor>=18?0:1)' || {
 echo "Install Node.js 22.18+ at /usr/bin/node (24 LTS recommended)." >&2; exit 1;
}
for tool in systemctl openssl sudo curl; do command -v "$tool" >/dev/null; done
mkdir -p "$HOME/.local/opt" "$HOME/.local/bin"
target="$HOME/.local/opt/betterrail"
link="$HOME/.local/bin/betterrail"
if [[ -d $target || ( -e $link && ! -L $link ) ]]; then echo "Unexpected BetterRail path. Check $target and $link." >&2; exit 1; fi
stage=$(mktemp -d "$HOME/.local/opt/.br93.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
install -m755 betterrail "$stage/betterrail"
if [[ -f $target ]]; then cp -pL -- "$target" "$stage/backup"; mv -fT "$stage/backup" "$target.bak"; fi
sudo /usr/bin/bash remote/install-service.sh "$@"
mv -fT "$stage/betterrail" "$target"
ln -sfnT "$target" "$link"
echo "BetterRail R9.3 installed. Start BetterRail, then open Settings → Remote Access."
