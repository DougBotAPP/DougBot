#!/usr/bin/env bash
# Gives a DougBot server's published apps their own addresses (docs/adr/doug-0191-published-apps.md) through a
# Cloudflare Tunnel that already reaches the server: adds *.DOMAIN to the tunnel's public hostnames and points the
# wildcard DNS record at the tunnel. Nothing else of the zone or the tunnel is touched. Then prints the line the
# server's .env needs.
#
#   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… ./install.sh --domain example.net --tunnel my-tunnel --dry-run
#
# Run it with --dry-run first: it reads, says what it would change and changes nothing. Running it again is safe.
# The token needs: Cloudflare Tunnel (edit) on the account, and DNS (edit) and Zone (read) on the domain's zone. The
# domain must be a zone of that account, and a whole registered domain: Cloudflare's own certificate covers one level
# under it, no more. Needs curl and node.
set -euo pipefail

domain=""
tunnel=""
service="http://localhost:3000"
dry=0
force=0

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
  echo
  echo "Options: --domain D (required), --tunnel NAME_OR_ID (required),"
  echo "         --service URL (where the tunnel finds DougBot, default $service),"
  echo "         --dry-run (change nothing), --force (replace a wildcard that goes elsewhere)."
}

while [ $# -gt 0 ]; do
  case "$1" in
  --domain | --tunnel | --service)
    [ -n "${2:-}" ] || { echo "install.sh: $1 needs a value" >&2; exit 2; }
    case "$1" in --domain) domain="$2" ;; --tunnel) tunnel="$2" ;; --service) service="$2" ;; esac
    shift 2
    ;;
  --dry-run) dry=1; shift ;;
  --force) force=1; shift ;;
  -h | --help) usage; exit 0 ;;
  *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

die() { echo "install.sh: $*" >&2; exit 1; }
domain="$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]')"
[ -n "$domain" ] || die "--domain is required"
[ -n "$tunnel" ] || die "--tunnel is required"
[[ "$domain" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] ||
  die "--domain must be a domain alone, with no scheme, port, path or *"
[[ "$tunnel" =~ ^[A-Za-z0-9._\ -]+$ ]] || die "--tunnel must be the tunnel's name or id"
[[ "$service" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "--service must be like http://localhost:3000"
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || die "set CLOUDFLARE_API_TOKEN"
[[ "$CLOUDFLARE_API_TOKEN" =~ ^[A-Za-z0-9._-]+$ ]] || die "CLOUDFLARE_API_TOKEN doesn't look like a token"
[[ "${CLOUDFLARE_ACCOUNT_ID:-}" =~ ^[A-Za-z0-9]+$ ]] || die "set CLOUDFLARE_ACCOUNT_ID"
for tool in curl node; do command -v "$tool" >/dev/null || die "$tool is needed"; done

api="https://api.cloudflare.com/client/v4"
cf() { # method path [json]; the token goes in on standard input, never where a process list shows it
  local out
  [ "$dry" = 0 ] || [ "$1" = GET ] || die "a dry run tried to change something ($1 $2)"
  out="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS --max-time 30 --config - -X "$1" "$api$2" -H "Content-Type: application/json" ${3:+--data "$3"})" ||
    die "couldn't reach Cloudflare ($1 $2)"
  node -e '
    let r;
    try { r = JSON.parse(process.argv[1]); } catch { console.error("Cloudflare did not answer in JSON"); process.exit(1); }
    if (!r.success) { console.error(JSON.stringify(r.errors ?? r)); process.exit(1); }
    process.stdout.write(JSON.stringify(r.result ?? null));
  ' "$out" || die "Cloudflare refused $1 $2"
}
# js VALUE FUNCTION [ARG…]: what the function makes of the JSON value.
js() { node -e 'const [v, f, ...a] = process.argv.slice(1); const out = eval(f)(JSON.parse(v), ...a); process.stdout.write(out == null ? "" : typeof out === "string" ? out : JSON.stringify(out));' "$@"; }

wildcard="*.$domain"
account="/accounts/$CLOUDFLARE_ACCOUNT_ID"
[ "$dry" = 0 ] || echo "Dry run: nothing is changed."

echo "1/4 Finding the zone $domain"
zones="$(cf GET "/zones?name=$domain&account.id=$CLOUDFLARE_ACCOUNT_ID")"
zone_id="$(js "$zones" '(z) => z[0]?.id')"
[ -n "$zone_id" ] || die "$domain isn't a zone of this Cloudflare account. It has to be a whole domain, not a name under one: the certificate Cloudflare gives covers *.$domain only then"

echo "2/4 Finding the tunnel $tunnel"
tunnels="$(cf GET "$account/cfd_tunnel?is_deleted=false&per_page=1000")"
found="$(js "$tunnels" '(all, name) => all.filter((t) => t.id === name || t.name === name)' "$tunnel")"
case "$(js "$found" '(t) => String(t.length)')" in
1) ;;
0) die "no tunnel $tunnel in this account (cloudflared tunnel list)" ;;
*) die "several tunnels are called $tunnel: give the id" ;;
esac
tunnel_id="$(js "$found" '(t) => t[0].id')"
if [ "$(js "$found" '(t) => t[0].config_src ?? (t[0].remote_config ? "cloudflare" : "local")')" = local ]; then
  die "this tunnel is set up by a config.yml on its machine, which this script can't reach. There, over the last rule, add:
  - hostname: \"$wildcard\"
    service: $service
and then: cloudflared tunnel route dns $tunnel_id \"$wildcard\""
fi

# Everything is read and judged before anything is written: a refusal leaves both halves as they were.
echo "3/4 Reading what is there"
config="$(cf GET "$account/cfd_tunnel/$tunnel_id/configurations")"
config="$(js "$config" '(r) => r?.config ?? {}')"
rule="$(js "$config" '(c, host) => (c.ingress ?? []).find((i) => i.hostname === host && !i.path)?.service' "$wildcard")"
# The first name in the rules that answers a request wins, so a catch-all must stay last.
next="$(js "$config" '(c, host, service) => {
  const rules = c.ingress ?? [];
  const last = rules.length && !rules.at(-1).hostname ? rules.at(-1) : { service: "http_status:404" };
  const named = rules.filter((i) => i !== last);
  const at = named.findIndex((i) => i.hostname === host && !i.path);
  if (at >= 0) named[at] = { ...named[at], service };
  else named.push({ hostname: host, service, originRequest: {} });
  return { config: { ...c, ingress: [...named, last] } };
}' "$wildcard" "$service")"
target="$tunnel_id.cfargotunnel.com"
records="$(cf GET "/zones/$zone_id/dns_records?name=$wildcard&per_page=100")"
records="$(js "$records" '(all) => all.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type))')"
dns="$(js "$records" '(all) => all.map((r) => r.type + " " + r.content + (r.proxied ? "" : " (not proxied)")).join(", ")')"
record_id="$(js "$records" '(all) => all[0]?.id')"

if [ -n "$rule" ] && [ "$rule" != "$service" ] && [ "$force" != 1 ]; then
  die "the tunnel already sends $wildcard to $rule. Run again with --force to send it to $service"
fi
if [ -n "$dns" ] && [ "$dns" != "CNAME $target" ] && [ "$force" != 1 ]; then
  die "$wildcard already points somewhere else: $dns. Run again with --force to point it at the tunnel"
fi
[ "$(js "$records" '(all) => String(all.length)')" -le 1 ] ||
  die "$wildcard has several records ($dns). Leave one at most and run again"

echo "4/4 Pointing $wildcard at DougBot"
if [ "$rule" = "$service" ]; then
  echo "    tunnel: already sends $wildcard to $service"
else
  echo "    tunnel: $wildcard -> $service${rule:+ (instead of $rule)}"
  [ "$dry" = 1 ] || cf PUT "$account/cfd_tunnel/$tunnel_id/configurations" "$next" >/dev/null
fi
body="{\"type\":\"CNAME\",\"name\":\"$wildcard\",\"content\":\"$target\",\"proxied\":true,\"ttl\":1,\"comment\":\"DougBot apps\"}"
if [ "$dns" = "CNAME $target" ]; then
  echo "    DNS: already points at the tunnel"
else
  echo "    DNS: $wildcard CNAME $target, proxied${dns:+ (instead of $dns)}"
  if [ "$dry" = 0 ]; then
    if [ -n "$record_id" ]; then cf PUT "/zones/$zone_id/dns_records/$record_id" "$body" >/dev/null
    else cf POST "/zones/$zone_id/dns_records" "$body" >/dev/null; fi
  fi
fi

if [ "$dry" = 1 ]; then
  echo
  echo "Nothing was changed. Run it again without --dry-run to do it."
  exit 0
fi
cat <<EOF

Done. Add to the DougBot server's .env and restart it:

APPS_DOMAIN=$domain

Then open https://nothing-here.$domain: DougBot's own "There is no app here" page means the way in works.
EOF
