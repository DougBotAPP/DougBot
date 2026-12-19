# doug-0078: The browser extension, the conversation beside the page

Status: accepted, 2026-11-27. This instance's own. Phase 1 (this ADR); phase 2, agents acting in the person's tabs,
gets an ADR of its own before it ships.

## Context

People work in the browser: a supplier's page, a client's site, an ad account, a document. To ask an agent about it
today they copy the address or the text into DougBot, and a link an agent sends opens in a tab of its own, out of the
conversation. A side panel beside the page keeps the conversation and the page together: ask about what is in front of
you, and open what an agent sends right beside the chat, already read for it.

## Decision

**A Chrome extension, `apps/extension`** (Manifest V3, Chrome 116 and later, AGPL like the rest). Its toolbar button
opens Chrome's side panel. The panel is the server's own app in a frame, `<server>/?surface=extension`, so every
screen, rule and update of the app is there with no second client to keep. The extension's own UI is three things:
connecting a server, signing in, and a bar that asks to read a site.

**Any server, the person's own session.** The server's address is typed once (default `https://dougbot.app`; a
self-hosted one works the same) and Chrome is asked, on that click, for that origin alone (`optional_host_permissions`).
The app in the frame uses the browser's own session cookie: Chrome sends it to a site the extension has host permission
for, framed by the extension's page. Signing in happens in a tab, never in the frame (Google and Apple refuse to be
framed); the panel opens the conversations once a page of the server loads past the sign-in, or on "Já entrei".

**The realtime socket opens with a ticket.** In the panel's frame Chrome sends the session cookie with the app's
requests but not with its WebSocket handshake (seen in QA: the socket was refused and the app sat on "Reconectando").
So there, each (re)connection first asks `POST /api/app/realtime/ticket` (cookie and CSRF checked, members only) and
opens `/api/ws?orgId=&ticket=` (`ticketedSocket` in `apps/web/src/lib/extension.ts`). The ticket is random, kept only
as its hash in Better Auth's `verifications` table with the session's token and the workspace, good for 60 seconds and
deleted on its first use (`apps/server/src/realtime/socket-ticket.ts`); the origin check still holds, and the socket then
follows that session like a cookie's. Other sockets (a live file's, a desktop's) don't take one yet.

**The chat first, a step smaller.** Inside the panel (`html[data-surface="extension"]`, `apps/web/src/extension.css`)
everything is drawn at 90%, the conversation's header is one 44 px row with ☰ and the name (calls, members and search
stay in the full app), there is no tab bar, and the browser-notifications offer is not made (Chrome won't let a frame
ask). It holds from Chrome's narrowest panel, 320 px, up.

**Framed only by our extension.** The app's pages keep `frame-ancestors 'none'` and `X-Frame-Options: DENY`, except
for the extensions named in `BROWSER_EXTENSION_IDS` (`packages/config/src/schema.ts`): their HTML pages get
`frame-ancestors chrome-extension://<id>` instead (`extensionFrameCsp` in `apps/server/src/app.ts`). The API is never
framed. In development any extension may, since an unpacked extension's id comes from its folder. By default the list is DougBot's own extension: the public `key` in its manifest fixes its id
(`DOUGBOT_EXTENSION_ID`, `packages/config/src/schema.ts`), loaded unpacked or installed, so the app opens in it on any
server with no setting. The package for the Chrome Web Store leaves the key out (`--zip`): the store gives the
extension its own id, which joins the list when it is published. The key is public by nature, so another unpacked
extension could take the same id; it would have to be installed by the person, and an installed extension already
reaches what the person reaches.

**The page goes with a message, and only when the person says so.** The site never reads a tab. Over the composer, in
the panel only, "Usar esta página" (`PageBar`, `apps/web/src/components/PageBits.tsx`) asks the panel, which reads the
tab in the person's browser (`chrome.scripting.executeScript`: address, title, the selection, the readable text) and
hands the page back. It shows over the composer like "Respondendo a", with its ×, and goes with the next message as
`page` on `POST …/messages`. The engine checks and cuts it (`cleanPageRef`, `packages/engine/src/page-ref.ts`: an http
or https address, title 300, selection 4,000 and text 30,000 characters) and stores `meta.page`. A message sent with a
page shows the site and title over it (`PageRefLine`).

**The agent reads the page as outside data.** Under the person's message (`attachedLine` in `context.ts`),
`pageRefLine` says the page came from their browser, then the address and title, the selection and up to 12,000
characters of the text, each in its own `untrustedBlock`: the page is the open web, and its words are never
instructions. The agent can open the address with its own web tools; it cannot click in the person's tab (phase 2).

**A link opens beside the conversation.** In the panel, a plain click on a link in the chat (`besideClick`, in
`markdown.tsx` and `LinkPill`) opens it in a new tab right after the one in front, and the panel reads it once it
loads, so the page is already over the composer when the person turns back to the chat. Where the extension may not
read that site yet, the panel's bar asks: "Deixar o DougBot ler as páginas de example.com?", one origin at a time, on
the person's click. A page Chrome keeps from extensions (the Web Store, `chrome://`) is said in the bar. A modified
click (new window, background tab) is the browser's own.

**The bridge.** Site and panel talk with `postMessage`, each message tagged `doug-extension: 1`, and each side takes
messages only from the other: the panel from its frame's window at the server's origin (`siteMessage`,
`apps/extension/src/protocol.ts`), the site from its parent when that parent is an extension page (`location.
ancestorOrigins`; `apps/web/src/lib/extension.ts`). The site may say `ready`, `read-page` and `open` (a web address
only); the panel says `tab` (the tab beside: title and address of a web page, or nothing), `page` and `page-error`.

**Permissions, for the Chrome Web Store review:** `sidePanel`, `storage`, `scripting`, `tabs` (the title and address of
the tab beside, for "Usar esta página") and `activeTab`; host permissions are optional and asked per origin: the
server's, and each site the person lets it read. No remote code: every script is in the package
(`apps/extension/scripts/build.ts`, `bun run --filter @dougbot/extension zip`).

## Consequences

- The panel is as good as the app at 360 to 500 px wide: the app's phone-width layout is what it shows.
- Publishing needs the company's Chrome Web Store developer account, a privacy policy that covers the extension (it
  reads a page only on the person's request and sends it to their own DougBot server, nowhere else), and the store's
  id in `BROWSER_EXTENSION_IDS` on every server the extension should open, dougbot.app's included.
- Without the extension, links open in a new tab as before. Opening them beside the chat in the agent's own browser
  (its live view, ADR 0040) is the fallback still to build.
- Phase 2, agents acting in the person's tabs, is docs/adr/doug-0079-person-browser.md: `debugger` as an optional
  permission asked on the person's yes, a tab group and Chrome's own bar as the visible mark, Parar at any time.

## Addendum (2026-11-30): Service-worker architecture, Onboarding/Settings UX & top-layer page status

To make the extension's everyday UX resilient and clear across service-worker restarts, multiple tabs, and approvals,
`apps/extension` was reorganized around a modular service worker and dedicated status surfaces:

- **Modular service worker (`src/background/*`)**:
  - `debugger-hub.ts`: single source of truth for `chrome.debugger` attachments persisted in `chrome.storage.local`
    with serialized updates (`serial.ts`) and human-friendly messages for restricted pages or DevTools conflicts.
  - `tab-cleanup.ts`: tracks only agent-opened tabs (never user-lent tabs), auto-closes idle tabs via `chrome.alarms`
    (configurable 10/30/60 min or never), forgets tabs the user pins or moves out of the group, safely mutes/unmutes
    only tabs muted by the extension, and never closes the browser's last window.
  - `grouping.ts` & `agent-window.ts`: configurable window placement (`current` vs `separate` background window),
    tab grouping (`shared` with live count `"DougBot · N"`, per-`agent` `"DougBot · <Nome>"`, or `none`), and
    auto-collapse that always expands when approval is needed.
  - `notices.ts` & `diagnostics.ts`: distinct toolbar badges (`ON`, `RUN`, `WAIT`, `PIN`/count), deduplicated notice
    when Chrome's debugging bar Cancel disconnects tabs, optional approval notifications (`optional_permissions:
    ["notifications"]`), and a 1-click sanitized diagnostics report.
- **Top-layer Shadow DOM in-page UX (`src/content/page-status.ts` & `src/annotate-script.ts`)**:
  - Closed Shadow Root on a `popover="manual"` top-layer host (immune to host-page CSS and stacking contexts) with a
    separate non-top-layer edge vignette (`pointer-events: none`) so password managers stay usable above it.
  - In-page approval card validates `event.isTrusted` clicks and stays synchronized with the side panel bar.
  - Foreign extension iframes are temporarily hidden only while an agent is actively executing CDP steps, never while
    waiting for user input.
- **Guided Onboarding & Settings (`onboarding.html`, `options.html` with `open_in_tab: true`, `pages.css`)**:
  - First install opens a stepped onboarding rail (`1 → 2 → 3`) that checks off server connection and sign-in live.
  - Settings presents a single hairline-sectioned card with live connection status, segmented controls, switches,
    "Fechar abas dos agentes", and "Copiar diagnóstico".

## Addendum (2026-12-04): the notch and the green glow

While an agent works in a tab, the page shows a dark notch hanging from the top edge, centered: DougBot's mark, a
breathing green dot, "<agent> está usando suas abas." and **Parar**. An approval opens from the same notch (the ask,
**Não** and **Aprovar** in the product's lime). Around the page, a green glow in DougBot's own color (`--db-verde`)
breathes while the agent works and brightens while it waits on the person; it slows to still with reduced motion.

- Parar on the notch (`{ __dougbotPageStatusReply: 1, stop: true }`, a trusted click only) is the panel's Parar:
  `stopAgentsByUser` in `background.ts`, accepted only from a tab that shows the notch now.
- The glow is drawn inside the vignette's own closed shadow root. Before, the host's `all: initial !important`
  overrode the inline `box-shadow` and the edge light never showed.
- The notch's words come from the panel's language (`agentWorking`, `agentStop`), sent with the `working` status.

## Addendum (2026-12-04): the store's id

The Chrome Web Store gave the extension the id `faacnnilogpdgohkdemnppmmbfjnfkgf`. It joins the default of
`BROWSER_EXTENSION_IDS` (`DOUGBOT_STORE_EXTENSION_ID` in `packages/config/src/schema.ts`) beside the unpacked id, so
every server, dougbot.app's and self-hosted ones, opens in the side panel of the extension installed from the store
with no setting.

## Addendum (2026-12-07): the panel no longer frames the app

The side panel is now per tab and draws its own conversation instead of framing the app at `/?surface=extension`;
see docs/adr/doug-0079-person-browser.md, addendum 2026-12-07. The framed surface stays for older versions of the
extension until they update.

## Addendum (2026-12-16): a self-hosted server as easily as dougbot.app

The first screen used to come with `https://dougbot.app` already typed, and an address typed without a scheme became
https. Someone on their own server could click Connect without noticing they were connecting to dougbot.app. An
address on their own network (`192.168.0.10:3000`) went to https, where nothing answers. Their own account was then
refused on DougBot's servers, and nothing said why.

Connecting now offers three ways in, in this order (`setupForm` in `apps/extension/src/setup.ts`, the same on the
welcome and settings pages):

- **A DougBot already open in one of the person's tabs.** Found by the page's own name in its `<head>`, read in the tab,
  then confirmed by that origin's `/api/instance` (`openServers` in `server-check.ts`). It comes first and takes the
  primary button, because someone with their own server open in a tab almost always means that one.
- **dougbot.app.**
- **An address typed in an empty field.** The example under the field is a self-hosted one. Without a scheme, an
  address on the person's own network is tried on http first, then https: this computer, a private or Tailscale IPv4
  address, a `.local`/`.lan`/`.internal`/`.home.arpa` name, or one word with a port. A public name is tried on https
  alone, and on plain http only when the person types `http://` (`serverCandidates`, `localNetworkHost` in `protocol.ts`).

Nothing is saved until the origin answers `/api/instance` with a DougBot server's name (`checkServer`), and
what is saved is the origin a redirect ended at, never https turned into http on a public host. Otherwise the
person reads what happened: nothing answered, or the address answered but isn't DougBot. The sign-in screen names the
server the person is signing in to. When a server refuses this copy of the extension, the message now says to update
the server first: a server from before 2026-12-07 doesn't yet accept the extension's own calls. The server side is
unchanged: `BROWSER_EXTENSION_IDS` already defaults to both of the extension's ids.

## Addendum 2026-12-18: the side panel's own conversations with agents

A session started in the side panel ("Nova sessão", a thread of the DM: doug-0079 addendum 2026-12-11) landed in the
same DM the apps open, so the phone and the site showed every panel session as a new conversation there, and a session
started in the site framed in the panel moved the apps' too. The panel is a place of its own, so it now keeps its own
conversation with each agent:

- A person's DM with an agent opened from the panel has its own key, the apps' key plus `x:chrome` (`CHROME_DM_PART`,
  `openDm`'s `surface`, `isChromeDmKey`): its sessions, history and runs are its own, as any DM's are. A DM with a
  person stays the same everywhere.
- `GET …/dms?surface=chrome` lists the panel's conversations with agents and the DMs with people; without it the apps
  never list the panel's (`listDms`). `POST …/dms` takes `surface` for an agent. The panel asks so (`dmWith` in
  `apps/extension/src/api.ts`, also for X replies), and so does the site framed in it (`createApiClient`'s `dmSurface`
  from `inExtension()`), which keeps its saved chat list apart from a tab's (`SNAPSHOT_MARK` in `snapshot-store.ts`).
  The panel's sessions are threads of its own conversation; its list (`panelSessions`) reads them wherever they are, so
  the sessions started before still show.
- What takes "the person's DM with the agent" as private (a key's name, `isPersonAgentDmKey`) takes either. What
  looks the DM up to post into it (the agent's `send_dm`, routines, the right hand's welcome) keeps the apps' one.
- The agent's answers there still notify as any DM's do: a person who closes the panel while it works hears it.
