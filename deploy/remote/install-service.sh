#!/usr/bin/env bash
set -euo pipefail
export PATH=/usr/bin:/usr/sbin:/bin:/sbin
umask 022
[[ $EUID -eq 0 ]] || exit 1
cd -- "$(dirname -- "$0")"
name=betterrail-remote
dest=/opt/$name
etc=/etc/$name
unit=/etc/systemd/system/$name
if [[ ! -d /run/systemd/system ]]; then echo 'systemd required' >&2; exit 1; fi
if (( $(cat /proc/sys/net/ipv4/ip_unprivileged_port_start) <= 942 )); then
 echo 'Port 942 must be reserved for privileged listeners.' >&2; exit 1
fi
if ! id "$name" >/dev/null 2>&1; then
 useradd --system --user-group --no-create-home --home-dir /var/lib/$name --shell /usr/bin/nologin "$name"
fi
[[ $(id -u "$name") != 0 && $(id -gn "$name") == "$name" ]]
install -d -m750 -o root -g "$name" "$etc"
mkdir -p /opt
stage=$(mktemp -d /opt/.br93.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/code"
install -m644 access.mjs approval.mjs gateway.mjs interactions.mjs mobile.mjs panel.mjs remote.mjs scan.mjs security.mjs tunnel.mjs panel.html panel.css panel.js scan.html package*.json "$stage/code/"
cp -R --no-preserve=ownership node_modules "$stage/code/"
if [[ -n $(find "$stage/code" ! -type f ! -type d -print -quit) ]]; then exit 1; fi
chmod -R u=rwX,go=rX "$stage/code"
port=24242
if [[ -f $unit.service ]]; then
 old=$(sed -nE 's#^ExecStart=/usr/bin/node remote.mjs (host|panel) ([0-9]+)$#\2#p' "$unit.service")
 if [[ $old =~ ^[0-9]{1,5}$ ]]; then port=$old; fi
fi
port=${BR_ENGINE_PORT:-$port}
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 && port != 942 )) || exit 1
sed "s/panel 24242$/panel $port/" "$name.service" > "$stage/new.service"
for ext in service socket; do
 if [[ -f $unit.$ext ]]; then cp -p "$unit.$ext" "$stage/old.$ext"; fi
done
if [[ -f $etc/admin.sha256 ]]; then cp -p "$etc/admin.sha256" "$stage/old.hash"; fi
if [[ ! -s $etc/admin.sha256 || ${1:-} == --reset-code ]]; then
 test -t 1 || { echo "Use a private terminal to receive the panel code." >&2; exit 1; }
 code=$(openssl rand -hex 16)
 printf '%s' "$code" | sha256sum | cut -d' ' -f1 > "$stage/hash"
fi
rollback() {
 trap - ERR
 set +e
 systemctl stop "$name.socket" "$name.service"
 if [[ -d $stage/old ]]; then
   mv "$dest" "$stage/failed"
   mv "$stage/old" "$dest"
 elif [[ ! -d $stage/code ]]; then mv "$dest" "$stage/failed"; fi
 for ext in service socket; do
   if [[ -f $stage/old.$ext ]]; then cp -p "$stage/old.$ext" "$unit.$ext"; else rm -f "$unit.$ext"; fi
 done
 if [[ -f $stage/old.hash ]]; then cp -p "$stage/old.hash" "$etc/admin.sha256"; else rm -f "$etc/admin.sha256"; fi
 systemctl daemon-reload
 if [[ -f $stage/old.service && $was_running == yes ]]; then systemctl start "$name.service"; fi
 echo 'Remote Host installation failed. Check journalctl -u betterrail-remote.' >&2
 exit 1
}
was_running=no
if systemctl is-active --quiet "$name.service"; then was_running=yes; fi
trap rollback ERR
if [[ -f $unit.socket ]]; then systemctl stop "$name.socket"; fi
if [[ -f $unit.service ]]; then systemctl stop "$name.service"; fi
if [[ -e $dest ]]; then mv "$dest" "$stage/old"; fi
mv "$stage/code" "$dest"
if [[ -f $stage/hash ]]; then install -m640 -o root -g "$name" "$stage/hash" "$etc/admin.sha256"; fi
install -m644 "$stage/new.service" "$unit.service"
install -m644 "$name.socket" "$unit.socket"
systemctl daemon-reload
systemctl start "$name.socket" "$name.service"
curl -q --noproxy '*' -fsS --max-time 10 http://127.0.0.1:942/ -o /dev/null
systemctl is-active --quiet "$name.service"
systemctl enable "$name.socket" "$name.service"
trap - ERR
echo "Remote Host ready · engine 127.0.0.1:$port"
if [[ -n ${code:-} ]]; then printf 'Save your Remote Access code in a password manager: %s\n' "$code"; fi
