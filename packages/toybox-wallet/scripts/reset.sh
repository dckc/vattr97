#!/bin/bash
# Start the deployed wallet over, for a demo: delete the Worker, which
# takes its Durable Objects and so all its state with it; deploy it again
# with the same OWNER_KEY; then, as the owner, make `erights` (a WebApp
# for www.erights.org) and a guest, `claude`, and forget the starters the
# demo doesn't use.
#
# usage: yarn reset --yes
# Keeps the key and the new links in $TOYBOX_WALLET_DIR
# (~/.config/toybox-wallet-cf by default): owner-key, owner-url,
# claude-guest-url. Makes a key there if there's none.
set -euo pipefail

if [ "${1:-}" != "--yes" ]; then
  echo "usage: yarn reset --yes  (deletes every host, guest, and name in the deployed wallet)" >&2
  exit 2
fi

dir=${TOYBOX_WALLET_DIR:-$HOME/.config/toybox-wallet-cf}
ua="toybox-wallet-reset (curl)"
umask 077
mkdir -p "$dir"
[ -s "$dir/owner-key" ] ||
  head -c 32 /dev/urandom | base64 | tr -d '\n=' | tr '+/' '-_' >"$dir/owner-key"

yarn build
yes | yarn wrangler delete --force || echo "nothing to delete; deploying anew" >&2
url=$(yarn wrangler deploy | grep -o 'https://[^ ]*workers\.dev' | head -1)
[ -n "$url" ] || { echo "deploy printed no workers.dev URL" >&2; exit 1; }
yarn wrangler secret put OWNER_KEY <"$dir/owner-key"

# the secret takes a moment to reach the Worker
for _ in 1 2 3 4 5 6; do
  frag=$(curl -sS -A "$ua" --data-binary @"$dir/owner-key" "$url/.toybox/owner") || frag=
  case $frag in "#agent="*) break ;; esac
  sleep 2
done
case $frag in "#agent="*) ;; *) echo "no owner link: $frag" >&2; exit 1 ;; esac
echo "$url/$frag" >"$dir/owner-url"
own=${frag#\#agent=}

api() {
  local out
  out=$(curl -sS -A "$ua" --data-binary @- "$url/api")
  if jq -e 'has("error")' <<<"$out" >/dev/null; then echo "$out" >&2; exit 1; fi
  echo "$out"
}
jq -n --arg a "$own" '{agent:$a, op:"call", target:"webApps", method:"makeWebApp", args:["http://www.erights.org/"], saveAs:"erights"}' | api >/dev/null
guest=$(jq -n --arg a "$own" '{agent:$a, op:"provideGuest", name:"claude"}' | api | jq -r .guest)
echo "$url/#agent=$guest" >"$dir/claude-guest-url"
for name in counters jwtSigners rholoSigners; do
  jq -n --arg a "$own" --arg n "$name" '{agent:$a, op:"forget", name:$n}' | api >/dev/null
done

echo "fresh wallet at $url; links in $dir: owner-url, claude-guest-url"
echo "a browser that held an old link: open the new one, then reload"
