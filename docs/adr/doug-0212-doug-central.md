# doug-0212: Doug Central, one command center over every workspace

Status: accepted, 2026-12-18. This instance's own. Builds on ADR 0137 (the right hand, "the Doug"), ADR 0085
(permissions), ADR 0173 (approvals), ADR 0183 (several accounts), ADR 9001 (the Portal),
[doug-0135](doug-0135-doug-wallet.md) (who pays a voice) and [doug-0162](doug-0162-approvals-in-words.md) (approvals
in words).

## Context

A person who runs several workspaces opens each one in turn to learn what happened, what waits on them and what to
ask. Each workspace already has its Doug (the agent with `builtin = 'right_hand'`), which knows that workspace and
works for that person there. What is missing is one place that gathers what every Doug can tell them and lets them
answer, without the place itself becoming a way around a workspace's walls.

## Decision

### 1. Each workspace stays on its own

Doug Central is the person's, not a workspace's: its routes live at `/api/app/doug-central*`, outside
`/organizations/{orgId}`, and read only the caller's memberships (`listMemberships`). Every read and every act takes
**one workspace at a time** with the person's own membership there (`getMembership`, `can`, `canTalkTo`), through the
same functions the workspace's own screens use (`listApprovals`, `listProposals`, `taskManager`,
`notificationCountsByOrg`, `openDm`, `postPersonMessage`, `decideApproval`, `decideProposal`). Nothing is computed
across workspaces but the person's view: no query joins two workspaces' rows, no Doug reads another's, and a message
sent to several Dougs is written as separate messages, one per workspace, each Doug reading only its own copy. The Doug
is told the person works through Doug Central and that it sees only its own workspace (`DOUG_CENTRAL_PROMPT`, in
`rightHandPrompt` for that person's DM when Doug Central is on).

A workspace that fails or takes longer than `DOUG_CENTRAL_TIMEOUT_MS` (4 s) reads `state: "unavailable"`; the others
answer. An act on several workspaces answers one result per workspace; an unexpected error reads
`doug_central.failed` (logged, never sent to the client), a known one keeps its code.

### 2. Standing decides what is read and what is acted on

| Standing | Read | Decisions | Write to its Doug, decide, delegate |
|---|---|---|---|
| `active` | yes | yes | yes, with the person's permissions |
| `hold` (agents stopped) | yes | no | refused (`workRefusal`) |
| `deleting` | yes | no | refused (`org.deleting`) |
| `suspended` | name and standing only | no | refused |

### 3. Pulse, decisions and work

`GET /doug-central` gives, per workspace: its Doug (id, name, handle, the person's DM with it), whether the person may
write to it now (`canTalk`: active, `post`, `canTalkTo`), how many runs work and wait there (a count, never what),
whether its Doug works in their DM, unread notifications, and the DM's last message as a list shows it. Then **one
triage** of what waits on the person:

- approvals they may decide (`canDecide`, pending, not expired);
- proposals they may decide;
- a client's change requests on the Portal (`portalColumnOf(item) === "adjusting"`), only in the workspace the
  installation's Portal belongs to (`portalHere`) and never a hidden client's; the client's words are marked `outside`.

The order is `compareDougCentralDecisions` (`packages/ui/src/doug-central.ts`): due first, then the riskier, then the
oldest, the key settling ties. The server and the apps use the same function, so a merge of several answers (§8) keeps
the order. `risk` is `high` for an outbound message or a draft and for tools named like merge, deploy, delete, publish
or pay; `review` says a draft should be read before approving.

`GET /doug-central/activity` is each workspace's task manager as the person sees it (ADR 0128): in progress and done in
the last day, at most 20 of each; what they may not see is a count.

### 4. Acting

- **Decide** (`POST …/decisions/decide`): an approval goes through `decideApproval`, which checks again who may decide
  it; Doug Central never offers "Aprovar sempre" (ADR 0173 keeps that on the card). `adjust` is a refusal with the
  person's words for the agent and needs `reason`. A proposal is accepted or refused; a Portal change is answered on the
  Portal or delegated.
- **Delegate** (`POST …/decisions/delegate`, one or many): each decision is found again as the person may see it in its
  own workspace (`doug_central.decision_not_found` otherwise), then one message per workspace, in their DM with its
  Doug, names only that workspace's decisions and the person's direction. **Handing a decision over is not a yes**: a
  delegate message with no direction of the person's own carries `meta.dougCentral.instructed: false`, and
  `decide_approvals` refuses to decide anything on it (`delegatedWithoutWords`, `approvals.delegated_not_a_yes`). The
  Doug does the work around it and brings the card back with its recommendation. With a direction, the words are the
  person's and doug-0162's rule applies as in any message.

### 5. Global command and Automático

`POST …/dispatch` posts the person's message, as they typed it, in their DM with the Doug of each workspace they chose
(at most 20), one workspace after the other, each refusal its own result. `clientId` makes a send idempotent per
workspace (`dc-` and a hash of the key and the workspace).

`POST …/route` (Automático) only suggests: rules in code (`rankDougCentralRoute`) over what the person already sees,
the names of their workspaces where they may write, those workspaces' agents (a name every workspace has proves
nothing) and the titles of decisions waiting on them. No model reads the message and nothing is sent; "todos" with a
word for the place picks every workspace. The apps preselect the suggestion (`routeSelection`, only workspaces still
open to write) and the person confirms.

### 6. Colors

Each workspace's Doug wears one of the eight app-icon colors (`DOUG_COLORS`, the same hex as `ICON_HEX`, a test holds
them equal). `assignDougColors` gives the person's chosen colors first (`chatPrefs.dougColor`, per workspace, through
`PUT …/doug-central/colors/{orgId}` or the existing `…/me/chat`), then each workspace its default (the n-th color by
the order the person joined), then the first free one, so no two workspaces repeat a color until there are more than
eight. The logo is the app icon's Doug in that color (`DOUG_LOGOS`, generated by `scripts/doug-logo.ts`), drawn by
`DougTileLogo` with the workspace's name under it.

### 7. "Ouvir ronda"

`GET …/briefing` is one chapter per workspace, written in code from the facts above in the person's language (never a
model, so it says nothing the pulse doesn't). With a voice on the server (`whatsappVoiceOut`: the server's ElevenLabs
key, else Doug Wallet's), `GET …/briefing/{orgId}/audio` speaks one chapter as that workspace's voice is paid; the
recording is kept 15 minutes per person and text, and at most 40 new ones an hour per person are made (429). Without a
voice, `audioAvailable: false` and the apps show the text.

### 8. Preferences, the offer and several accounts

`users.doug_central` (jsonb, the person's across workspaces and devices; made by `EXTRA_COLUMNS`) holds `enabled`,
`offerDismissed` and `startHere` (only while enabled), changed by `PUT …/doug-central/prefs` and read in `GET /me` as
`dougCentral` with `shouldOffer`: two or more workspaces they can work in (active or on hold), not on, never refused
(`shouldOfferDougCentral`).

A browser with several accounts (ADR 0183) asks each account's server for its own overview; the apps merge them with
`mergeDougCentralOverviews`, keys prefixed by the account, and each decision acts only through the account it came
from. No server sees another account's workspaces.

### 9. Fixed on the way

The right hand's Portal sector card (`sector-cards/sectors.ts`, doug-0020) read the installation's Portal for any
workspace; it now reads it only in the workspace it belongs to (`portalHere`), like every other Portal read.

## Questions answered

| Case | What happens |
|---|---|
| One workspace | Everything answers; `shouldOffer` is false, so the apps don't offer it. |
| No decisions | `decisions: []`; the chapter says nothing waits. |
| Different permissions per workspace | Each workspace's own: decisions only where `canDecide`; `canTalk` false where they may not post or talk to the Doug; a send fails only there. |
| A workspace on hold, being deleted or suspended | §2. |
| Several accounts | §8. |
| A workspace fails or is slow | `state: "unavailable"` for it; the rest answer. A send fails only there. |
| Same send twice | Same `clientId`, no second message. |
| The bug-report desk (doug-0064) | Left out for whoever only reports there, as in `GET /me`. |
| Delegated without a direction | No approval is decided on it (§4). |

## Consequences

- The apps get one place over every workspace without any workspace's data reaching another or any Doug: isolation is
  the per-workspace functions, not a new access model.
- The overview is read often (30 s while on screen); each workspace's reads are the same ones its own screens make,
  bounded by the timeout. A workspace with many runs costs one grouped count.
- Its screens (web, desktop, phone) come next and read only these routes and `@dougbot/client`'s `doug-central` hooks.

## Addendum 2026-12-18: the screens on the web and the desktop

- **Where it lives.** `/central` (`routes/central.tsx`, `pages/DougCentralPage.tsx`, `components/doug-central/*`) is
  outside every workspace's shell: nothing on it is one workspace's. `?ws=<orgId>` opens that Doug's conversation
  (its DM, read and written through that workspace's own routes and socket) inside the page, with the other Dougs in
  a bar above it and one click back.
- **The ways in.** The workspace switcher's first row (the account menu's, the glass rail's and the desktop title
  bar's, `SwitchEntry.tsx`), shown on a server that has it once it is on or there are two workspaces
  (`showsDougCentralEntry`); Início's choice, which sets `startHere`, and `/`, which opens it while
  `startsInDougCentral`; the Mac's Go menu above the workspaces once there are two (`goDougCentral`).
- **The offer.** A dialog over the workspace while `GET /me` says `shouldOffer`. "Agora não" is the server's
  `offerDismissed`; × only skips it in that tab. While it is off, the page itself shows the same offer as a card.
- **Several accounts.** The page reads only the signed-in account's overview. Another account's or server's
  workspaces show as tiles with what the switcher already knows (name, unread, signed out or offline) and open in
  their own place; their decisions are never read here. The overview still goes through `mergeDougCentralOverviews`,
  so a later read per account adds a source and nothing else.
- **Deciding.** A plain decision is approved on one press. A sensitive one or one with a draft to read
  (`approveNeedsConfirm`) asks once more in a sheet. Every delegation sheet says delegating approves nothing, and a
  batch lists how many go to each workspace's Doug before anything goes.
- **The global command.** Automático asks `route` and the person confirms the Dougs in a sheet; one Doug picked gets
  the message at once; several or all are confirmed. Each send has one `clientId` per press, and its result lists each
  workspace, delivered or why not, with the way to that Doug's conversation.
- **Live voice** stays the workspace's own (its key, its voice): "Voz ao vivo" opens the Doug's DM there with
  `?call=<dmChannelId>`, and `AutoCall` starts the call or asks for the key.
- **One look.** Cards and tiles are the Vidro system's fake glass; only dialogs, sheets, menus and the composer blur.
  A Doug's color is changed at once from its card and goes back if the server refuses (`useSetDougCentralColor`).
  The rules the screens apply are `@dougbot/client/lib/doug-central-view` and the words are `dougCentral.*` in every
  language, for the phone's screens to read the same.

## Addendum 2026-12-18 (2): the phone and the tablet

- **Where it lives.** `/central` is a pushed screen of the phone app (`app/(app)/central.tsx`,
  `src/features/doug-central/*`), outside the tab bar: nothing on it is one workspace's. `?ws=<orgId>` opens that
  Doug's conversation, and so does `dougbot://central?ws=` or a link to `/central` on the server
  (`centralFromUrl`, read by `+native-intent.tsx` and `appLinkFromUrl`).
- **The ways in.** The first row of "Seus workspaces" while `showsDougCentralEntry`; a choice in "Ao abrir o app",
  which sets `startHere` (and turns the center on), honored at launch by `useOpenStart` while `startsInDougCentral`;
  the offer as a sheet while `shouldOffer`, where "Agora não" is the server's `offerDismissed` and closing it only
  skips it until the app starts again.
- **The layout is one pure function**, `centralLayout` (`layout.ts`): a phone shows the Dougs two by two and scrolls
  them sideways past four; from 768 points it is a tablet, the content holds at 960, four Dougs a row and the
  decision's details beside its actions; at 900 or more in landscape a Doug's conversation opens beside the list
  instead of over it. The kit's `Sheet` is a centered card on a tablet as it already was in landscape.
- **Deciding.** The decision in front moves with a swipe or the arrows; the same rules as the web ask once more for a
  sensitive approval, say delegating approves nothing and count a batch per workspace before it goes. The ronda plays
  through the app's own player (`voice/playback`), chapter by chapter, each with its way to the place it speaks of.
- **The global command and the voice.** The composer's chip picks Automático, one Doug, several or all, with the same
  confirmation and `clientId` as the web. Live voice is the workspace's own: in the open workspace it starts the call
  in place; for another it opens that Doug's conversation there.
- **A Doug's conversation** is its DM read and written through that workspace's own routes (read again every five
  seconds while it isn't the open workspace), with the other Dougs above it and a way into the workspace.
- **One look.** Tiles and cards are static glass with no shadow; blur stays on the header, the composer and the
  sheets; the presence dot sits at the face's top corner, clear of the eyes; outside places open only through
  `open-link.ts`. `apps/mobile/test/doug-central.test.ts` holds the layout, the links and these rules.
- **The iPad.** The app still declares `ios.supportsTablet: false`, so an iPad runs it as a phone. The layout above
  is ready for it and already serves Android tablets; turning the iPad on is the owner's decision, since it changes
  what the store reviews and the screenshots it asks for.

## Addendum 2026-12-20 — My day and Council

The web, desktop and mobile apps put **Overview**, **My day** and **Council** in the same Central. The last two
use the signed-in account on this server. Another account's tiles in the switcher grant no access.

**My day** gathers the person's open assignments and the events they created or were invited to, except declined
invitations. Each workspace reads independently under §1. The person sees which workspace owns each item, can filter
by workspace, and gets a warning on an incomplete read. The apps use the same local calendar day, recurrence times,
overlap check and deadline groups. Completing a task locks the assignment, checks the person's permission again and
uses the workspace's usual issue update. There is only one copy of the task.

**Council** is an explicit exception to §1 for a question and the resulting arguments. The person chooses two or
three agents they may talk to. Across workspaces they must confirm sharing with those agents' AI providers before
the request is accepted. Each receives the question and its own public role. The first agent compares the numbered
opinions, without participant or workspace identifiers. A material disagreement allows one round of replies and a
final recommendation that can preserve dissent. Text the person includes in the question goes to every participant.
The job cannot read chats, tools, memories or the person's day, post messages, approve work or execute the advice.

The server returns a ticket immediately. A background job in the first agent's workspace runs the first opinions in
parallel, rechecks access before each round and charges each agent's own AI. Councils share the background limit
with routines. Each person can have one in progress and retains the latest ten under their account. A turn gets
45 seconds and the consultation expires after four minutes including queue time. Missing replies leave a partial
report where possible. Cancellation prevents further writes. A report is visible only to its requester while they
still have access to every participant.
