#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
if (( EUID == 0 )); then echo "Run install-linux.sh as your desktop user." >&2; exit 1; fi
if [[ $(uname -sm) != "Linux x86_64" ]]; then echo "Linux x86-64 required." >&2; exit 1; fi
case "${1:-}" in
  ""|--reset-code|--desktop-only) ;;
  *) echo "Usage: bash install-linux.sh [--reset-code|--desktop-only]" >&2; exit 1;;
esac
sha256sum --quiet -c SHA256SUMS
opt="$HOME/.local/opt"
bin="$HOME/.local/bin"
mkdir -p "$opt" "$bin"
target="$opt/betterrail"
link="$bin/betterrail"
stage=$(mktemp -d "$opt/.br93.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
install -m755 -T betterrail "$stage/betterrail"
if [[ ${1:-} != --desktop-only ]]; then
 /usr/bin/node -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22||major===22&&minor>=18?0:1)' || {
   echo "Install Node.js 22.18+ at /usr/bin/node (24 LTS recommended)." >&2; exit 1;
 }
 for tool in systemctl openssl sudo curl; do command -v "$tool" >/dev/null; done
 sudo /usr/bin/bash remote/install-service.sh "$@"
fi
backup=""
oldlink=""
newtarget=no
newlink=no
rollback() {
 trap - ERR
 set +e
 if [[ $newlink == yes && -L $link ]]; then unlink "$link"; fi
 if [[ -n $oldlink && ( -e $oldlink || -L $oldlink ) ]]; then mv -T -- "$oldlink" "$link"; fi
 if [[ $newtarget == yes && -f $target ]]; then mv -T -- "$target" "$stage/failed"; fi
 if [[ -n $backup && ( -e $backup || -L $backup ) ]]; then mv -T -- "$backup" "$target"; fi
 echo "Desktop update failed. Check $target and $link." >&2
 exit 1
}
trap rollback ERR
if [[ -e $target || -L $target ]]; then
 backup=$(mktemp -d "$opt/betterrail.backup.XXXXXXXX")/betterrail
 mv -T -- "$target" "$backup"
 echo "Previous installation: $backup"
fi
mv -T -- "$stage/betterrail" "$target"
newtarget=yes
if [[ ! -L $link || $(readlink -- "$link") != "$target" ]]; then
 if [[ -e $link || -L $link ]]; then
   oldlink=$(mktemp -d "$bin/betterrail.backup.XXXXXXXX")/betterrail
   mv -T -- "$link" "$oldlink"
   echo "Previous launcher: $oldlink"
 fi
 ln -sT -- "$target" "$link"
 newlink=yes
fi
test -f "$target"
test ! -L "$target"
test -x "$target"
test -L "$link"
test "$target" -ef "$link"
cmp -s betterrail "$target"
trap - ERR
echo "BetterRail R9.7.1 installed: $target"
