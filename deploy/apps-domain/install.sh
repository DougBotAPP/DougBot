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
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

cf_raw() { # method path out_file [json]; token goes in on stdin, never in argv
  [ "$dry" = 0 ] || [ "$1" = GET ] || die "a dry run tried to change something ($1 $2)"
  printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -sS --max-time 30 --config - -X "$1" "$api$2" -H "Content-Type: application/json" ${4:+--data "$4"} >"$3"
}
cf_write() { # method path json
  local out_file="$tmp_dir/write.json"
  cf_raw "$1" "$2" "$out_file" "$3" || die "couldn't reach Cloudflare ($1 $2)"
  node -e '
    const fs = require("node:fs");
    let r;
    try { r = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { console.error("Cloudflare did not answer in JSON"); process.exit(1); }
    if (!r.success) { console.error(JSON.stringify(r.errors ?? r)); process.exit(1); }
  ' "$out_file" || die "Cloudflare refused $1 $2"
}

wildcard="*.$domain"
account="/accounts/$CLOUDFLARE_ACCOUNT_ID"
[ "$dry" = 0 ] || echo "Dry run: nothing is changed."

# 1/4 & 2/4 are independent reads: fetch zone and tunnels in parallel, then parse both in one node process.
echo "1/4 Finding the zone $domain"
echo "2/4 Finding the tunnel $tunnel"
cf_raw GET "/zones?name=$domain&account.id=$CLOUDFLARE_ACCOUNT_ID" "$tmp_dir/zones.json" &
pid_zones=$!
cf_raw GET "$account/cfd_tunnel?is_deleted=false&per_page=1000" "$tmp_dir/tunnels.json" &
pid_tunnels=$!
rc_zones=0; rc_tunnels=0
wait "$pid_zones" || rc_zones=$?
wait "$pid_tunnels" || rc_tunnels=$?
[ "$rc_zones" = 0 ] || die "couldn't reach Cloudflare (GET /zones?name=$domain&account.id=$CLOUDFLARE_ACCOUNT_ID)"
[ "$rc_tunnels" = 0 ] || die "couldn't reach Cloudflare (GET $account/cfd_tunnel?is_deleted=false&per_page=1000)"

parsed_zt="$(node -e '
  const fs = require("node:fs");
  const [zonesFile, tunnelsFile, domain, tunnel, wildcard, service] = process.argv.slice(1);
  const readCf = (file, label) => {
    let r;
    try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch {
      console.error("Cloudflare did not answer in JSON");
      console.error("install.sh: Cloudflare refused " + label);
      process.exit(1);
    }
    if (!r.success) {
      console.error(JSON.stringify(r.errors ?? r));
      console.error("install.sh: Cloudflare refused " + label);
      process.exit(1);
    }
    return r.result ?? null;
  };
  const zones = readCf(zonesFile, "GET /zones");
  const zoneId = zones?.[0]?.id ?? "";
  if (!zoneId) {
    console.error("install.sh: " + domain + " isn" + String.fromCharCode(39) + "t a zone of this Cloudflare account. It has to be a whole domain, not a name under one: the certificate Cloudflare gives covers *." + domain + " only then");
    process.exit(1);
  }
  const tunnels = readCf(tunnelsFile, "GET cfd_tunnel") ?? [];
  const found = tunnels.filter((t) => t.id === tunnel || t.name === tunnel);
  if (found.length === 0) {
    console.error("install.sh: no tunnel " + tunnel + " in this account (cloudflared tunnel list)");
    process.exit(1);
  }
  if (found.length > 1) {
    console.error("install.sh: several tunnels are called " + tunnel + ": give the id");
    process.exit(1);
  }
  const t = found[0];
  const src = t.config_src ?? (t.remote_config ? "cloudflare" : "local");
  if (src === "local") {
    console.error("install.sh: this tunnel is set up by a config.yml on its machine, which this script can" + String.fromCharCode(39) + "t reach. There, over the last rule, add:\n  - hostname: \"" + wildcard + "\"\n    service: " + service + "\nand then: cloudflared tunnel route dns " + t.id + " \"" + wildcard + "\"");
    process.exit(1);
  }
  process.stdout.write(zoneId + "\t" + t.id + "\n");
' "$tmp_dir/zones.json" "$tmp_dir/tunnels.json" "$domain" "$tunnel" "$wildcard" "$service")" || exit 1
IFS=$'\t' read -r zone_id tunnel_id <<<"$parsed_zt"

# Everything is read and judged before anything is written: a refusal leaves both halves as they were.
echo "3/4 Reading what is there"
cf_raw GET "$account/cfd_tunnel/$tunnel_id/configurations" "$tmp_dir/config.json" &
pid_cfg=$!
cf_raw GET "/zones/$zone_id/dns_records?name=$wildcard&per_page=100" "$tmp_dir/records.json" &
pid_dns=$!
rc_cfg=0; rc_dns=0
wait "$pid_cfg" || rc_cfg=$?
wait "$pid_dns" || rc_dns=$?
[ "$rc_cfg" = 0 ] || die "couldn't reach Cloudflare (GET $account/cfd_tunnel/$tunnel_id/configurations)"
[ "$rc_dns" = 0 ] || die "couldn't reach Cloudflare (GET /zones/$zone_id/dns_records?name=$wildcard&per_page=100)"

target="$tunnel_id.cfargotunnel.com"
node -e '
  const fs = require("node:fs");
  const [cfgFile, recFile, nextFile, outFile, wildcard, service] = process.argv.slice(1);
  const readCf = (file, label) => {
    let r;
    try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch {
      console.error("Cloudflare did not answer in JSON");
      console.error("install.sh: Cloudflare refused " + label);
      process.exit(1);
    }
    if (!r.success) {
      console.error(JSON.stringify(r.errors ?? r));
      console.error("install.sh: Cloudflare refused " + label);
      process.exit(1);
    }
    return r.result ?? null;
  };
  const cfg = readCf(cfgFile, "GET configurations")?.config ?? {};
  const rules = cfg.ingress ?? [];
  const rule = rules.find((i) => i.hostname === wildcard && !i.path)?.service ?? "";
  // The first name in the rules that answers a request wins, so a catch-all must stay last.
  const last = rules.length && !rules.at(-1).hostname ? rules.at(-1) : { service: "http_status:404" };
  const named = rules.filter((i) => i !== last);
  const at = named.findIndex((i) => i.hostname === wildcard && !i.path);
  if (at >= 0) named[at] = { ...named[at], service };
  else named.push({ hostname: wildcard, service, originRequest: {} });
  fs.writeFileSync(nextFile, JSON.stringify({ config: { ...cfg, ingress: [...named, last] } }));

  const allRecs = readCf(recFile, "GET dns_records") ?? [];
  const records = allRecs.filter((r) => ["A", "AAAA", "CNAME"].includes(r.type));
  const dns = records.map((r) => r.type + " " + r.content + (r.proxied ? "" : " (not proxied)")).join(", ");
  const recordId = records[0]?.id ?? "";
  fs.writeFileSync(outFile, [rule, dns, recordId, records.length, ""].join("\0"));
' "$tmp_dir/config.json" "$tmp_dir/records.json" "$tmp_dir/next.json" "$tmp_dir/state.bin" "$wildcard" "$service" || exit 1

{
  IFS= read -r -d '' rule
  IFS= read -r -d '' dns
  IFS= read -r -d '' record_id
  IFS= read -r -d '' record_count
} <"$tmp_dir/state.bin"
next="$(cat "$tmp_dir/next.json")"

if [ -n "$rule" ] && [ "$rule" != "$service" ] && [ "$force" != 1 ]; then
  die "the tunnel already sends $wildcard to $rule. Run again with --force to send it to $service"
fi
if [ -n "$dns" ] && [ "$dns" != "CNAME $target" ] && [ "$force" != 1 ]; then
  die "$wildcard already points somewhere else: $dns. Run again with --force to point it at the tunnel"
fi
[ "$record_count" -le 1 ] ||
  die "$wildcard has several records ($dns). Leave one at most and run again"

echo "4/4 Pointing $wildcard at DougBot"
if [ "$rule" = "$service" ]; then
  echo "    tunnel: already sends $wildcard to $service"
else
  echo "    tunnel: $wildcard -> $service${rule:+ (instead of $rule)}"
  [ "$dry" = 1 ] || cf_write PUT "$account/cfd_tunnel/$tunnel_id/configurations" "$next"
fi
body="{\"type\":\"CNAME\",\"name\":\"$wildcard\",\"content\":\"$target\",\"proxied\":true,\"ttl\":1,\"comment\":\"DougBot apps\"}"
if [ "$dns" = "CNAME $target" ]; then
  echo "    DNS: already points at the tunnel"
else
  echo "    DNS: $wildcard CNAME $target, proxied${dns:+ (instead of $dns)}"
  if [ "$dry" = 0 ]; then
    if [ -n "$record_id" ]; then cf_write PUT "/zones/$zone_id/dns_records/$record_id" "$body"
    else cf_write POST "/zones/$zone_id/dns_records" "$body"; fi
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
