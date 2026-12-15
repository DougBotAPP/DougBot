# doug-0191: Published apps, each at its own address

Status: accepted (2026-12-15) · This instance's own · Builds on doug-0133 (mini-apps), ADR 0113 (the isolated page),
ADR 0056 (the operator API) and ADR 0088 (codes by email)

## Context

An agent makes a page, a person keeps it as an app (doug-0133), and then wants to send it to someone: the team, a
customer, anyone. Until now an app opened only inside the workspace, for a member, with no records of its own.

Publishing one means serving code that an agent wrote, to people who trust the address it is at, next to a workspace
whose session can read mail and approve payments. The question was less how to serve a page than what a page gone wrong
can reach. Three independent reviews of the design were weighed against each other. This is what they settled, and why.

## Decision

### 1. An origin per app, on a domain that is nothing else

- An app is published at `https://<slug>.<APPS_DOMAIN>` (the examples here use `example.net`), or
  `https://<APPS_HOST_PREFIX><slug>.<APPS_DOMAIN>` when an operator sets `APPS_HOST_PREFIX` (such as `app-`) to share one
  domain cleanly with another service under a single wildcard certificate without hostname collisions, never on the
  workspace's own domain. `APPS_DOMAIN` at, above or under `PUBLIC_URL`'s host stops the server from starting: a page
  there could plant cookies for the sign-in, and people would read the product's name over a stranger's page.
- A server with no such domain serves apps at `<PUBLIC_URL>/a/<slug>`, so publishing works on every installation. There
  the isolation is the frame's (§2) and the cookie's path, not the origin's, which is why a domain is recommended.
  Where there is a domain, the folder only redirects to it: an app has one origin.
- The apps' side is an application of its own (`apps/server/src/apps-site`), chosen by `Host` before anything else in
  the server sees the request. No workspace route, page, session or socket is reachable from an app's host: `/api/*` is
  404 and a WebSocket upgrade is refused. In a folder, the only cookies passed on are the app's own.
- Names are global to the server, one label, never one the product keeps, and a name once used is never given to another
  app: an old link can't come to open somebody else's page.
- `APPS_HOSTING` (on by default) stops all of it at once. It is not tied to `LOCAL_APPS`: nothing is served before a
  person publishes. Only the release that is out is served, never a draft and never an older one, which may have been
  taken back for a reason.

### 2. Our page outside, the agent's page in a frame

The address opens our page (`apps/web/app-shell.html`): the app's name, who is signed in, the sign-in, the confirmation
of a download, the words for the Doug. The app runs in a frame inside it, from `/_doug/frame/<release>`.

- **An opaque origin, said twice**: by the frame's `sandbox` attribute and by the response's own
  `Content-Security-Policy: sandbox`. The app has no cookies, no storage and no reach to our page, and that holds even
  if the attribute were lost.
- **No way out to the network**: `default-src 'none'`, `connect-src 'none'`, `form-action 'none'`, pictures and fonts
  only from the page itself.
- **Navigation.** No CSP directive stops a page from navigating itself, and `location = "https://…?data"` is a way to
  carry data out. What stops it is the page around it: its `frame-src 'self'` also covers where the frame goes next.
  Checked in Chrome: a `location` change, a meta refresh, a link, a form, a popup and the top window all end with no
  request made. This is why the frame is never served outside our page: without `Sec-Fetch-Dest: iframe` and
  `Sec-Fetch-Site: same-origin` it answers 403. A request with no such headers is refused too, so apps need HTTPS
  (or localhost) and a browser of 2023 or later.
- **What is left open.** A name looked up in DNS and WebRTC are not covered by any policy all browsers know. The frame
  says `webrtc 'block'`, which Chrome doesn't know (it logs that it ignores it). A page that carried data out so would
  carry what its own visitor may read in that one app. It is accepted, and what the publish check is for.
- **Storage** is a stand-in kept in memory (`localStorage` throws at an opaque origin, and pages agents write use it
  without asking). `doug.state` is kept per browser on a published app. What has to last goes in records.
- **Libraries** (`three`, `chart`) are the server's own copies from pinned packages at `/_doug/lib/<name>-<version>/`,
  cached for a year since the version is in the address. The publish check refuses every `import` and every outside
  script, so a published app uses the globals `THREE` and `Chart`, which its manifest's `libs` turns on. The same names
  resolve in an import map for a draft's preview.

### 3. Who asks: the host decides, never the app

`createAppHost` (`packages/client/src/lib/local-app-host.ts`) is the one host side, for the preview and for the published
page.

- A message counts only from that frame's own window.
- What leaves the page, spends something or speaks for the person (a sign-in, a download, waking an agent, words for the
  Doug) needs a touch by the person, read from the host's own browser (`navigator.userActivation`). The app's word for
  it (`engaged`) is ignored: it is the app's code that would be saying so.
- "Ask the Doug" shows the words to the person, who edits them, copies them and goes to the workspace. An app never
  posts in a conversation.
- `doug.agent.trigger` names an action a person bound to an agent beforehand. Its `payload` is accepted and dropped:
  what a visitor types must not reach an agent as instructions by this door. Agents read records as outside data.
- An app's connected services (`uses`) don't work on a published page: they run on a member's rights, and a published
  page has visitors.

### 4. Two doors, never one

- **A member** signs in with DougBot: the app's address keeps a PKCE verifier and a state in a cookie, the workspace's
  side checks the session, the membership, the workspace's standing and the app's list, and gives a code good once, for
  a minute, for that app and that browser. Where the browser is sent back is made from the app's name as stored. Nothing
  in the request is an address. There is no consent page: the app learns a name and an email, only of people its
  workspace already has.
- **Anyone else** proves an email with a six-digit code, or opens an invitation once.
- **An email never makes a member.** A code typed for a member's address signs in an outsider (`kind: "external"`,
  `team: false`) with that address. Membership comes only through the first door. Otherwise whoever reads one mailbox
  for a minute would be the team. Member rows hold no address, so the two can't meet in the table either.
- The answer to "send me a code" is the same for an address that was invited and one that wasn't, limits included. The
  email has no link to click and the app's name is cut and inert: it is sent by us with words a stranger chose.
- An invitation's link carries its token after `#`, out of logs and referrers, and is spent by a press, not by opening:
  mail programs open links ahead of people.
- The cookie is `__Host-doug_app` (`HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`), so no sibling app can set or read
  it. Every change must come from that app's own origin, as JSON.
- A session is read in full on every request: the membership as it is now, the app's list, a block, the workspace's
  standing, and the app's **access epoch**, which moves with every change of who may open it. Someone removed is out at
  the next request, and an open change feed ends at its next beat (25 s).

### 5. Records

The app asks for its records through our page (`/_doug/db/*`), always the live ones, with the rights of whoever is
signed in (the rules are the engine's, `local-apps/records.ts`). The change feed says that a collection changed, never
what: the app asks again and is answered by its own rights. A visitor who didn't sign in may only leave something in an
`inbox` that the app's owner opened, with limits per address and per app.

### 6. Taking an app down

Its owners pause or unpublish it. The operator suspends one app
(`POST /api/operator/v1/orgs/{orgId}/apps/{appId}/suspend` and `/unsuspend`) without touching its workspace: every
session ends, none comes back with it, and nobody in the workspace can publish it again meanwhile. A workspace that is
suspended or being deleted serves nothing. A visitor reads the same page in every case.

### 7. Certificates and the domain

`deploy/apps-domain` points a wildcard at the server through a Cloudflare Tunnel or Caddy. Caddy makes one certificate
per app on demand and asks `/_doug/tls-ask` first, which says yes only for an app open now: without it, made-up names
would use up the certificate limit.

**Public Suffix List.** Until a domain is listed, browsers treat sibling apps as one site, so `SameSite` doesn't part
them. The design doesn't count on it: `__Host-` cookies, the exact origin on every change and the frame's fetch metadata
hold without it. The domain DougBot's own server uses should ask to be listed once it is settled, as one more wall. It
takes weeks to reach browsers and is as slow to undo.

## Not chosen

- **Apps on the workspace's domain with a strict policy alone.** One mistake in one header would put an agent's page
  beside the sign-in.
- **The app as the page itself, with no frame.** Its own origin would then hold the session cookie's requests, and its
  self-navigation would have nothing around it to stop it.
- **A token in the page for the records.** The app would hold it, and whatever the app holds can leave.
- **Signing a member in by their email's code.** See §4.
- **Letting an app ask for the network through a list of hosts.** It turns every published page into a way out. A server
  side that calls services for an app can come later, with its own decision.

## Consequences

- That a name is taken can be told from outside: a closed app and an unknown one answer differently, and so does
  `/_doug/tls-ask`. What the app is called, who made it and what it holds can't.
- Every open page with a live list holds a connection (10 per visitor, 1,000 per app, on each server process).
- An app's records are one server's, behind one origin, with no offline copy.
