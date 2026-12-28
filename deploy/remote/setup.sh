#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mode=${1:-proxy}
case "$mode" in
  proxy|edge)
    domain=${2:?pass a DNS name}
    network=${3:?pass the existing nginx-proxy network}
    email=${4:?pass your ACME email}
    ip=${5:-}
    if [ "$mode" = edge ]; then
      test -s lan.crt || { echo 'Copy lan.crt from the PC first' >&2; exit 1; }
      : "${ip:?pass the private address of the PC}"
    fi
    ;;
  lan) ip=${2:?pass the private address of the PC};;
  *) echo 'Use proxy, lan or edge' >&2; exit 1;;
esac
if [ -e .env ]; then echo '.env exists. Edit it manually or use docker compose up -d --build.' >&2; exit 1; fi
if [ "$(id -u)" = 0 ]; then
  echo 'Run as the non-root owner of this directory so the container can read the restricted files.' >&2
  exit 1
fi
if [ -n "$ip" ]; then
  echo "$ip" | awk -F. 'NF!=4 {exit 1} { for(i=1;i<=4;i++) if($i!~/^[0-9]+$/ || $i>255)exit 1 }
   !($1==10 || ($1==192 && $2==168) || ($1==172 && $2>=16 && $2<=31)) {exit 1}'
fi
if [ "$mode" != lan ]; then
  case "$domain$network$email" in *[!A-Za-z0-9._@+-]*) echo 'Invalid domain, network or mail' >&2;exit 1;; esac
fi
if [ "$mode" != edge ]; then
  if [ ! -e host_token ]; then openssl rand -hex 32 >host_token; fi
  grep -Eq '^[0-9a-f]{64}$' host_token
  chmod 600 host_token
fi
if [ "$mode" = lan ]; then
  if [ ! -e lan.key ] && [ ! -e lan.crt ]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
      -subj /CN=relay.internal -addext subjectAltName=DNS:relay.internal -keyout lan.key -out lan.crt
  fi
  test -s lan.key && test -s lan.crt || exit 1
  chmod 600 lan.key
fi
{
  case "$mode" in
    proxy) echo 'COMPOSE_FILE=compose.yaml:compose.proxy.yaml';;
    lan) echo 'COMPOSE_FILE=compose.yaml:compose.lan.yaml';;
    edge) echo 'COMPOSE_FILE=compose.edge.yaml:compose.proxy.yaml';;
  esac
  printf 'RELAY_UID=%s\nRELAY_GID=%s\n' "$(id -u)" "$(id -g)"
  if [ "$mode" != lan ]; then
    printf 'RELAY_DOMAIN=%s\nPROXY_NETWORK=%s\nACME_EMAIL=%s\n' "$domain" "$network" "$email"
  fi
  if [ -n "$ip" ]; then printf 'RELAY_LAN_IP=%s\n' "$ip"; fi
} >.env
echo 'Ready. Review .env, then run docker compose config -q && docker compose up -d --build'
