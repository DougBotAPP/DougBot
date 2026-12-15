# doug-0146: A public address through DougBot, without Tailscale

Status: accepted (2026-12-14); production activation separate · This instance's own · Builds on ADR 0066 §7 (the server here and its reach), doug-0121
(the setup joins Tailscale), doug-0061 (Google sign-in through DougBot's site) and doug-0135 §5 (an installation's
identity at DougBot's relay)

## Context

A server that runs on a person's own computer (the desktop app's "Run DougBot on this PC", ADR 0066 §7) or on a machine
with no domain (the one-command install, ADR 0060) has no address the rest of the team can open. Today the only way to
give it one is the person's own Tailscale: `tailscale serve` shares the server on their tailnet at
`https://<device>.<tailnet>.ts.net`. Every person who wants to open it, phones included, must install Tailscale, sign in
to the same tailnet and keep it connected.

That is where people stop. A colleague invited to the workspace can't open the invitation's link without joining the
owner's tailnet first; the owner has to invite them there too, in another product; a phone with Tailscale off gets a page
that never loads. And when the tailnet's own pieces fail (its DNS off, its HTTPS certificate not yet issued, the tool
out of its usual folder), the desktop app's cover could only say "Connect Tailscale" (fixed to say what it knows in
#391, but the person is still stuck).

agentes.chat never had this problem because its server is in the cloud and a person's computer only dials out to it
(ADR 0025). A self-hosted server is the other way round: the people dial in to it. DougBot stays self-hosted (the
server and its data stay on the person's machine; DougBot is not a SaaS), so the server can't move to the cloud. What
can move is the direction of the connection: the server dials out, as a runner does, and DougBot's side carries the
people's requests back through that connection.

The owner's decisions (2026-12-07): the easiest way for a team to join wins; the addresses live on a domain of their
own, never under `dougbot.app`; any installation may have one, held by limits rather than by approval.

## Decision

### 1. What a person sees

- **Desktop app.** The first screen offers **From anywhere** in one switch, off by default. It needs no separate
  network account. Adding a workspace and Preferences › Servers also offer **Only on my Tailscale network** as an
  alternative. The card shows the address and QR code once HTTPS is verified.
- **Invitations.** Every invitation link and the workspace link are on that address, so the team's way in is: open
  the invitation and **Continue with Google** (doug-0061). An address or a connect QR code alone
  (`dougbot://connect?server=…`, ADR 0066) selects the server, not a workspace membership or session.
  On a loopback-only installation, including after fallback, setup skips invitations. The invite dialog explains
  how to enable remote access instead of making a link that would point to the recipient's own computer.
- **One-command install.** The setup asks "How will people open it?" with From anywhere first, then a domain of one's
  own, then Tailscale (doug-0121). Enter alone keeps a new installation local. `--network dougbot` opts in.
  A new server's private `/owner#claim=…` link is written to `.env.owner-link` (0600); only its hash goes in
  `.env`. The first account can use a password or verified Google identity. A same-origin POST verifies the
  claim before leaving for Google. Only the server's sealed state carries its proof; the callback checks the
  claim is still configured and the transaction checks again that no account exists. The desktop uses its owner key.
- The name is `d-` followed by the first 20 hex characters of SHA-256 of the installation UUID. It is stable,
  and public. The owner can also reserve one permanent shortcut per installation. The suggestion is derived
  locally from the workspace name and published only on confirmation. The relay keeps the reservation after
  removal to prevent reassignment. HTTPS GET and HEAD redirect to the stable origin's root, discarding the
  path, query and fragment. Login, cookies, QR codes and invites stay on the stable origin.

### 2. The address: Cloudflare Tunnel on a domain of its own

- DougBot's account at Cloudflare holds a separate domain for these addresses, `TUNNEL_DOMAIN`, never `dougbot.app` or
  a subdomain of it: a server anyone may modify must not be able to set cookies on DougBot's own site or borrow its
  name for phishing. The operator chooses a dedicated two-label zone, also separate from the relay's own site.
- Each installation gets one remotely managed Cloudflare Tunnel and one proxied DNS record
  `<name>.<TUNNEL_DOMAIN>` → `<tunnel id>.cfargotunnel.com`, its ingress `http://127.0.0.1:<the server's port>`.
  Cloudflare's universal certificate covers the first-level names; nothing on the server handles TLS.
- The server runs `cloudflared tunnel run` with `TUNNEL_TOKEN` in its child environment, not in argv (the shape of Firecrawl Local,
  `startFirecrawlLocal`: a clean environment, restarted when it ends, its process group ended on close), in the image
  and in the desktop app's bundled server alike. The binary is pinned by version and checksum: the image installs it;
  the desktop app downloads it on first use into its data folder.
- Before authentication starts, the server resolves `PUBLIC_URL` to the assigned HTTPS origin. It only opens the
  tunnel to users after a random HTTPS probe returns this boot's proof; the ingress pins the Host and has a 404
  fallback. Plain HTTP is refused. `GET /api/instance` reports `publicTunnel.status` live, never credentials.
  The installer and desktop save the new address on `ready` only and attempt to roll back on failure. A new
  installation keeps its owner claim even on cancellation or rollback. The local link uses Docker's published
  `HOST_PORT`, not the container's port. A rejected grant leaves the reservation separate from the origin in
  use. `instance_tunnel.local_fallback` lets `password-link` select that origin even in a separate process, without
  requesting a grant. A retry of an existing failed tunnel restarts only the app to request a fresh grant. The
  desktop moves the server list entry and signs in again. Stop ends the connector; disabling also requests deletion.
- Cookies: a sibling name under `TUNNEL_DOMAIN` could set a cookie on the whole domain. The domain goes on the Public
  Suffix List once it qualifies; until then (and after) a server reached on it names its session cookies with the
  `__Host-` prefix, which no sibling can set or overwrite.

### 3. DougBot's tunnel relay (`TUNNEL_RELAY_SERVE=on`, only on DougBot's site)

`apps/server/src/routes/tunnel-relay/`, mounted at `/api/tunnel-relay/v1`, server to server. It holds the Cloudflare
API token (`CLOUDFLARE_TUNNEL_API_TOKEN`, permissions: Cloudflare Tunnel edit on the account, DNS edit on
`TUNNEL_DOMAIN` alone) and `CLOUDFLARE_ACCOUNT_ID`; no installation ever sees it.

- **Identity** as doug-0135 §5: `POST instances` registers an installation (limited per address and in total), every
  other call carries `Authorization: Bearer <id>.<secret>`; a separate registration from the wallet's, so one can be cut
  off without the other.
- `PUT tunnel { port }` creates or recovers the tunnel, sets its loopback route (port 1024–65535), adds the proxied
  DNS record and answers `{ url, token }`. `DELETE tunnel` removes the matching record and tunnel. Failed cleanup
  remains queued. A per-installation lease serializes changes; a reservation counts against capacity until released.
- The installation keeps both credentials sealed in `instance_tunnel`, never in `.env`. The relay stores the hash
  of the registration secret. During a transient outage the connector can reuse its last token only for the same
  installation, relay, address and port. Revocation or switching off invalidates this local fallback.
- The relay polls batches of 25 due addresses each minute, normally checking connections hourly. After 30 days
  without a connection it deletes the tunnel. Restarting the installation can recreate it with the same address.

### 4. Limits and abuse

- One tunnel per installation. Up to five registrations per IP per day, 500 total per day, six changes per minute per
  installation. Preserve the client IP at the relay's trusted proxy and share the rate limiter across replicas.
- On the separate operator listener, `GET /api/operator/v1/tunnel-relay/installations?offset=0` lists up to 100.
  `PUT /api/operator/v1/tunnel-relay/installations/{id}/standing` with `{"suspended":true}` blocks new grants and
  requests removal. Check `cleanupPending` and confirm DNS and the connector are gone. Set `suspended` to `false`
  to allow a new connection. Keep the operator API and keys off the public tunnel.
- The tunnel serves the DougBot server only: its ingress is the server's port and nothing else, set by the relay (a
  remotely managed tunnel's routes are the relay's, not the installation's).
- Set `TUNNEL_RELAY_CAPACITY` below both the available account tunnel and zone DNS quotas. Full reservations or a
  provider quota refusal return `capacity`. Tailscale and local access are independent alternatives.

### 5. Privacy

The people's traffic to a server on this address passes through Cloudflare, which terminates TLS. That is said where
the person chooses: From anywhere says the connection goes through Cloudflare, Only on my Tailscale network says it
stays between the person's devices. The address service handles registration, DNS and connector credentials, not
workspace traffic. Its operator and Cloudflare are trusted to control ingress. Google sign-in is separate: the Google
relay temporarily sees the verified identity and return address as described in doug-0061.

### 6. Configuration

- On an installation: `PUBLIC_TUNNEL` (`off` default in the image, `on` when the setup or the desktop app chose From
  anywhere), `TUNNEL_RELAY_URL` (default `https://dougbot.app`).
- On DougBot's HTTPS site only, configure `TUNNEL_DOMAIN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_TUNNEL_ZONE_ID`,
  `CLOUDFLARE_TUNNEL_API_TOKEN` (permissions in §3) and `TUNNEL_RELAY_CAPACITY`, then `TUNNEL_RELAY_SERVE=on`.
  Use the active zone's own ID. Verify a wildcard certificate, HTTPS redirects, WebSockets and a cache bypass
  for the dedicated zone. Keep those settings and credentials out of the installation image.
- For Google, keep `GOOGLE_RELAY_SERVE=on` on the site with its server-side Google client and
  `{PUBLIC_URL}/api/google-relay/callback` registered. Self-hosts use the default `GOOGLE_RELAY_URL`.
- All in `packages/config/src/schema.ts`, then `bun run docs:env`.

## Consequences

- A team joins a self-hosted DougBot with a link and a Google account: no Tailscale, no other product, phones
  included. Tailscale stays for those who want the traffic only between their own devices.
- The server stays on the person's machine with its data; DougBot only holds the name and the tunnel.
- DougBot must operate a second domain and protect its reputation: abuse is handled by suspending tunnels.
- The desktop app downloads one more pinned binary (`cloudflared`) on first use of From anywhere; the image carries it.

## Follow-ups

1. Activate the dedicated zone and relay (§6). Before release, test a real VPS and desktop from outside their
   networks: owner link, Google sign-in, invitation, phone QR, WebSocket, restart, suspension and DNS removal.
2. Publish the compatible server image, installer and desktop app. Apply for the Public Suffix List when eligible.
3. Keep the reserved name list and operator suspension controls current.
