# Published apps on a domain of their own

Every app a person publishes gets an address of its own, `https://<name>.example.net`, apart from the workspace's. Why it
works this way: [doug-0191](../../docs/adr/doug-0191-published-apps.md).

Without any of this, apps are served at `<PUBLIC_URL>/a/<name>` and work. A domain gives each app its own origin, which
is what keeps two apps' cookies and storage apart in the browser.

```
browser ──https──▶ Cloudflare (*.example.net) ──tunnel──▶ cloudflared ──▶ DougBot :3000   finds the app by Host
        └─https──▶ Caddy (*.example.net, a certificate per app) ────────▶ DougBot :3000
```

## The domain

- A **registered domain used for nothing else** (`example.net` here). What runs there was written by agents, so it must not
  share a domain with your sign-in, your site or your email. The server refuses to start with `APPS_DOMAIN` at, above or
  under `PUBLIC_URL`'s host.
- `.app` is a good ending for it: browsers only ever open it over HTTPS.
- Addresses are one level under it. Names the product keeps (`www`, `api`, `mail`…) are never given to an app.
- If the same zone is shared with another service that claims hostnames there, set `APPS_HOST_PREFIX=app-` so published
  apps live at `https://app-<name>.example.net` under the same `*.example.net` wildcard without colliding with names
  whose prefix that service reserves.

## With a Cloudflare Tunnel

You need the domain as a zone on Cloudflare, a tunnel that already reaches the server (Zero Trust › Networks ›
Tunnels), and an API token with **Cloudflare Tunnel (edit)** on the account and **DNS (edit)** and **Zone (read)** on
the zone.

```bash
export CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=…
./install.sh --domain example.net --tunnel my-tunnel --dry-run   # reads, says what it would change, changes nothing
./install.sh --domain example.net --tunnel my-tunnel
```

`--service` is where the tunnel finds DougBot: `http://localhost:3000` (the default) when cloudflared runs on the same
machine, `http://dougbot:3000` when it is a container on the same Docker network. The script:

1. finds the zone and the tunnel,
2. reads the tunnel's rules and the zone's wildcard record, and stops if `*.example.net` already goes somewhere else
   (`--force` replaces it),
3. adds `*.example.net` to the tunnel's rules, over the last one, with every other rule as it was,
4. adds the proxied record `*.example.net CNAME <tunnel id>.cfargotunnel.com`.

By hand, it is those same two things: a public hostname `*.example.net` on the tunnel and that record. A tunnel set up by
a `config.yml` takes the rule there, and the script prints it.

Then, in the server's `.env`, `APPS_DOMAIN=example.net`, and restart it.

On that zone:

- Turn **Always Use HTTPS** on (SSL/TLS › Edge Certificates). Sign-in cookies are only sent over HTTPS.
- Leave **Rocket Loader**, **Email Address Obfuscation** and Web Analytics' automatic setup off. They write scripts into
  pages, and an app's page refuses scripts it didn't come with.
- Make no "Cache Everything" rule. Whatever may be cached says so itself.

## With Caddy

For a server on the compose file's `https` profile (SELF_HOSTING.md, "A public domain instead"). Point `*.example.net` at
the server (an A record, and AAAA if it has IPv6), not proxied. Then, in the folder of `docker-compose.yml`:

1. Copy [`Caddyfile.example`](Caddyfile.example) there as `apps.Caddyfile` and write your domain in it.
2. Make `docker-compose.override.yml`, which upgrades leave alone (if there is one already, add these lines to it):

   ```yaml
   services:
     caddy:
       command: caddy run --config /etc/caddy/apps.Caddyfile --adapter caddyfile
       volumes:
         - ./apps.Caddyfile:/etc/caddy/apps.Caddyfile:ro
   ```

3. Add `APPS_DOMAIN=example.net` to `.env` and run `docker compose up -d`.

Caddy gets one certificate per app, the first time it is opened, after asking DougBot at `/_doug/tls-ask` whether that
app exists and is open. Let's Encrypt gives about 50 new certificates a week per registered domain: for more apps than
that, use the tunnel, or a Caddy built with your DNS provider's module and one wildcard certificate.

Any other proxy works too, as long as it has a certificate for `*.example.net`, keeps the request's `Host`, sets
`X-Forwarded-For` to the client and doesn't hold back `text/event-stream`.

## Checking it

```bash
curl -sI https://nothing-here.example.net | head -1                              # 404, from DougBot
curl -s -o /dev/null -w '%{http_code}\n' \
  'http://localhost:3000/_doug/tls-ask?domain=a-published-app.example.net'        # 200 for an app that is open
```

## Turning it off

`APPS_HOSTING=false` and a restart stops every published app at once, with everything kept. One app is stopped by its
owners (paused or unpublished) or by the server's operator
(`POST /api/operator/v1/orgs/{orgId}/apps/{appId}/suspend`).

## The Public Suffix List

Browsers treat `a.example.net` and `b.example.net` as one site until the domain is on the
[Public Suffix List](https://publicsuffix.org/submit/). Nothing here waits for that: the cookies are `__Host-`, which no
sibling app can set or read, and a request from another app is refused by its origin. Being listed is one more wall.
A domain used by many unrelated people should ask to be listed; being listed is slow to undo, so ask only once the
domain is settled.
