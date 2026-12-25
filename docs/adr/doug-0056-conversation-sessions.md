# doug-0056: A conversation's sessions ("Nova sessão")

Status: accepted. This instance's own. 2026-11-21. Asked by the owner with the redesign (docs/adr/doug-0055-redesign-vidro.md,
the pencil at the conversation's top right). Builds on ADR 0015 and doug-0038 (parallel work: runs keep their own
sessions) and on how a computer brain resumes a session (`brains/select.ts`).

## Context

A conversation with an agent is one long thread. People want what a chat app's "new chat" gives: an empty screen and an
agent that starts fresh on a new subject, without the old conversation in its context (and its cost), while the agent
keeps what it learned (memory, skills) and the earlier conversation stays one tap away.

## Decision

1. **A session is a boundary in the conversation**, a row of `conversation_sessions` (org, channel, who started it,
   when, made by `EXTRA_COLUMNS`). A session runs from its start to the next one's. The conversation before the first
   boundary is the first session (`first` in the routes).
2. **The agent's context respects it.** `buildRunContext` (`context.ts`) reads the conversation's top-level history only
   inside the window of the session that was current when the run was made (`sessionWindowAt`, `inSessionSql`). Its
   memory, skills, the workspace's context and everything else `context.ts` adds stay: none of them is the
   conversation. A thread keeps its own history.
3. **A computer brain starts a new session too.** `sessionFor` never resumes a brain session from a run made before the
   current boundary, so Claude Code or Codex start without the earlier turns.
4. **Nothing at work is lost.** A run's window is its own creation's, so a run that was at work when the boundary came
   (or waits and comes back later) still reads what it read. The runs at work at the boundary are kept on the new
   session (`held_run_ids`): their replies belong to the session before (the new one's context and screen leave them
   out), and a run always reads its own messages.
5. **Earlier sessions are kept and listed**: `GET …/channels/{channelId}/sessions` (the current one first, each with
   its title, the first thing a person said in it, its dates and its count), `GET …/sessions/{id}/messages` (one
   session, read only) and `POST …/sessions/{id}/reopen`: a new boundary now that carries the reopened session's
   stretches (`spans`), so the agent reads it again and the screen shows it; the session it replaced stays listed.
   `POST …/sessions` starts one. Only who reads the conversation does any of it (`requireChannelAccess`).
6. **The screen** shows the current session only (its stretch and what it carries, `inCurrentSession` in
   `packages/client/src/conversation/types.ts`); older pages stop at the session's earliest stretch. In a channel the
   pencil starts a session there the same way, for everyone in it. The web's "···" › "Sessões anteriores" lists them
   and reopens one; the phone app uses the same hooks (`useSessions`, `useStartSession`, `useReopenSession`,
   `useSessionMessages`).

## Consequences

- One more read per run (the session row, indexed by org, channel and time) and one condition on the history query.
- A conversation with no boundary behaves exactly as before.
- Search, the Drive and notifications are not split by session: they find a message wherever it is, and opening it
  from there shows it in its conversation as before.

## Addendum 2026-11-21: for everyone in the conversation, and the closed session compacted into knowledge

Asked by the owner: "iniciei nova sessão, ele limpa a sessão da pessoa ou de todos naquele canal, e enquanto limpou a
sessão atual, a anterior é compactada e serve como knowledge, memória".

1. **Who it clears.** A boundary is the conversation's, so it clears it for everyone in it. A DM between a person and
   an agent is theirs alone: the pencil is that person's new session with that agent. In a channel (or a group DM) it
   is one boundary for all its people and agents: every agent's next run there starts from it, and everyone's screen
   moves to it (the channel event `conversation.session`, `started`). The new session opens with one quiet line, "Ana
   começou uma nova sessão" (`startedBy` on the session), never a message: nothing is posted, so no agent reads it and
   nothing wakes.
2. **Who may.** Whoever reads the conversation and may write in it (`post`, with the channel's exceptions, ADR 0134),
   and an administrator always (`requireSessionStarter`). Someone who only reads a channel (an announcements channel)
   can't clear it for the others: `403 session.not_allowed`, said by the apps as "Só quem pode escrever nesta conversa
   começa uma nova sessão nela." Reopening an earlier session is the same act and takes the same rule. Starting one
   in a closing workspace is refused like posting (`closedRefusal`).
3. **The screen.** A session someone started shows its quiet line and the messages after it: no intro, no setup card,
   no suggestions. Runs at work keep reporting in the session before (§4), shown in "Sessões anteriores".
4. **Compaction.** The boundary's transaction writes a `session_summaries` row for the session it closes (unique per
   boundary, `closed_by`; created by `EXTRA_COLUMNS`, with `org_id`) and queues `session.compact` (Postgres outbox, ADR
   0005; a long job, keyed by the boundary). The job (`session-compaction.ts`):
   - waits while a run held in the closed session still works (queued or running: its report belongs there), coming
     back on the outbox's backoff at most `HELD_WAIT_ATTEMPTS` times, then compacts what is there; a run waiting on a
     person (an answer, an approval, a connection) may wait for days, so the summary never waits for it;
   - reads the session's messages (its stretch, minus replies of runs held from the session before, plus its own held
     runs' replies) once, through the Model Gateway (kind `summary`, the workspace's summary model, billed to it with
     its usage recorded), outside text marked untrusted as reflection does;
   - keeps the summary on the row (title, summary, decisions, open items, who asked what, and the files its messages
     carried, read from the messages themselves) and as the conversation's memory: a `thread_summary` item whose
     `channel_ids` is the conversation alone, `reach: "here"`, searchable with `search_context`;
   - consolidates what it distilled (decisions, facts, preferences, open questions, each citing its messages) into the
     memory system like a thread's reflection: `consolidateItem` (merged with what exists), secrets and
     permission-bending text refused, people's words as human evidence and agents' as agent claims, uncited items
     dropped. Each item's `channel_ids` is the conversation, so a DM's knowledge is injected only in that DM and a
     private channel's only there (`injectableChannels`); a public channel's reaches a DM only as any public channel's
     memory does, read by whoever is there. `reach: "here"`: the workspace's business never travels to an agent's
     copies in other workspaces (ADR doug-0013). Lessons stay with the run-end learning (ADR 0120).
   - is idempotent: a done or empty row is left alone; the summary is written once under a row lock; what it distilled
     waits on the row until saved, so a retry saves it without asking the model again. A session with nothing in it is
     `empty` with no model call. A failure leaves the session closed and the job retries; at its last attempt the row
     says `failed` ("Sessões anteriores" says the summary couldn't be written; the messages are all there).
5. **The next session's context.** `buildRunContext` adds "# Earlier sessions here (summaries)": the latest
   `EARLIER_SESSIONS_MAX` summaries of sessions closed before the run's own, short, with what is still open. The
   memory retrieval (`retrieveForRun`) brings back the distilled items that match the request. The raw messages of an
   earlier session never come back, and "what agents already did here" counts only this session's runs.
6. **Computer brains.** Unchanged from §3: the next turn after a boundary starts a new CLI session (`sessionFor` never
   resumes one from before it).
7. **The apps.** `GET …/sessions` gives each session `startedBy` and, once closed, `summary` (`status`, `title`,
   `text`, `decisions`, `openItems`, `files`). The web shows the quiet line and the summary above an earlier session's
   messages; a session's name is its summary's title once written (`sessionTitle`). The phone's redesign calls `PUT
   …/sessions/current` to go back to an earlier session, served as a reopen; its realtime handler reads the sessions
   again on `conversation.session` (`apps/mobile/src/features/sessions/session-summary.ts`, with the summary's line
   for its "Sessões anteriores").
8. **Reopening brings the session back whole.** A held run is held away from the new session's own stretch only:
   inside what a session carries (`spans`), every message shows and is read, the agents' replies, their approval cards
   and what their runs delivered included (`inSessionSql`, `inCurrentSession`). A reopen holds only the runs at work
   that belong to the session it closes, never the reopened session's own (runs made inside what it carries), so a
   run still waiting there goes on reporting in it.

## Addendum 2026-11-22: a run's messages belong to the session it started in

A run still working when the pencil is pressed keeps its session (`held_run_ids`), and so do its messages, whenever
they are posted:

- **Where messages are read.** An earlier session's view (`sessionMessages`), its count in "Sessões anteriores"
  (`listSessions`) and its compaction (`session-compaction.ts`) all take the late messages of its own runs: the next
  session's held runs, minus those held into it from further back. Its own stretch leaves out what runs held from the
  session before posted in it. The current session's view has an open end, never a far-away date.
- **The new session.** It never shows those messages and its model never reads them (`inCurrentSession` on the apps,
  `inSessionSql` for the context). One quiet line per run says "<Agente> respondeu na sessão anterior · Ver", where
  its first late message landed (`lateRepliesIn`, `packages/client/src/conversation/types.ts`). "Ver" opens the session
  the run started in (`sessionOfRun`) at that message, on the web and on the phone.
- **A summary already written.** It takes the late reply as one more line (`foldLateReply`, called from the
  executor's `post`), appended instead of written again: what it distilled was saved to memory once. A summary still
  pending reads the reply with the rest, as before.
- **Which runs take a new message.** A message after the pencil never joins a run of the session before
  (`inCurrentSession` in `run-scope.ts`), and a run reads only its own session's other runs (`inSessionOf`).

## Addendum 2026-11-24: a reopened session brings back what its runs said late

A run held by the pencil answers in the session it started in, even after the boundary. Reopening that session used
to carry only its time stretch, so the late answer (the pull request the run had just opened, say) stayed out of the
reopened session, on screen and in the agent's reading. A carried stretch now keeps the runs that change what it owns:
`skip`, the runs held from the session before it (their messages inside it are not its own), and `late`, the runs it
closed with still at work (their messages after it are). Both are optional in `SessionSpan`, so older rows read as
before; `spanSql` applies them on the server and `inSpan` in the apps.

## Addendum 2026-11-25: sessions are a conversation with an agent, not a group's

Asked by the owner: "grupo não era pra ter iniciar nova sessão, é grupo". A group's header has no pencil and its "···"
no "Sessões anteriores" (`ConversationPill`'s `sessions`, off in `ChannelHeader`; the phone's `ChatScreen` offers both
only in a DM). A DM with an agent keeps them. The routes stay as they are, so a session started in a group before keeps
its boundary.

## Addendum 2026-12-07: a held run's live line stays in its session on the web too

From a QA report (issue #414): with two windows on one DM, one asked, the other started a new session and asked too,
and the new session showed the first run's "pensando" and streamed words next to its own run's, read as one mixed
answer ("Brasília. 56."), and a late answer of another subject took the screen of a run still thinking. The messages
were already left out (`inCurrentSession`); the web's live blocks were not. The rule is one set for both apps,
`heldRunsOf` (`packages/client/src/conversation/types.ts`): the web's `runVisible` in `ChannelPage.tsx` leaves those
runs out of the new session's timeline and activity bar, as the phone's `heldRuns` already did. Their reply lands in
the session they started in, with the quiet line "respondeu na sessão anterior · Ver" here.

## Addendum 2026-12-10: sessions as tabs

From issue #553: "+" replaced the one visible session, and going back meant opening "⌄". The lab's header now shows a
DM's sessions as a browser's tabs (`SessionTabs.tsx`), for the Doug and every agent one talks to.

- A tab is a chain of sessions. Going to a tab reopens its latest session, which makes a new session that continues it,
  so a tab is named by its chain's root (`sessionRootKey` in `packages/client/src/lib/session-tabs.ts`, `first` for the
  conversation's first session) and keeps its place while the person goes back and forth. `latestOfChains` recognises
  the first session as continued whenever a session carries a stretch from the beginning.
- Which tabs are open is the person's, kept on the device (`agentes.session.tabs`, per person and workspace, the latest
  60 conversations). The server says only which session is current: that one is always open, at the end when it is new
  here ("+", a reopening from "⌄", another device). `resolveSessionTabs` reconciles the two, at most 12 tabs. "×" closes
  as a browser does (the tab in front gives way to its right neighbour, else its left) and deletes nothing: a closed
  tab with anything in it is listed under "⌄", which opens it again as a tab.
- Reopening a session nothing was said in adds no stretch (`stretchesOf`). Back and forth between two tabs filled
  `SPANS_MAX` with empty stretches and dropped the conversation's first ones, and an empty "+" tab peeked away from came
  back carrying an empty stretch and no longer read as new.
- The start and reopen hooks put the new current session in the list at once, so a tab switches without waiting for the
  list to be read again. A tab whose carried messages are older than the latest page (the other tabs said more than a
  page since) has them read once from `…/sessions/{id}/messages` (`ChannelPage.tsx`).

## Addendum 2026-12-11: a tab's name

A person asked to rename a tab from its right click, to call the work in it by its name. A tab's name is the first
thing said in it until then.

- The name belongs to the tab, not to one session: every visit to a tab makes a new session, so a name kept on a session
  would be lost on the next one. It is stored by the tab's root (`conversation_session_names`, `channel_id` and `tab`,
  `first` for the conversation's first session), which the server finds as the apps do (`tabOf` beside
  `sessionRootKey`).
- The list says it apart from the first line (`name` beside `title`), and it comes before both the first line and the
  closed session's summary title wherever a session is named (`sessionTitle`, web and phone). Blank gives the tab back
  its first line.
- Naming is `PUT …/sessions/{sessionId}/title` (`renameSession`), at most `SESSION_TITLE_MAX` characters, for whoever
  may start a session there: in a channel the tabs are everyone's. It is announced as `conversation.session` with the
  change `renamed`, which only reads the list again.
- On the web the tab's menu (a right click, the menu key) has "Renomear aba" and "Fechar aba"; F2 and a double click
  rename too, in place (`RenameField`, shared with a spreadsheet's sheets). A conversation that never had a boundary
  has no session to name yet.

## Addendum 2026-12-11: switching tabs at the speed of a click

Going to a tab waited for the server: it reopened the session, read every session of the conversation twice to do it
(two queries each, and every switch adds one, so each switch was slower than the one before), then the list and the
messages were read again before the tab came forward. Now the tab comes forward at the click:

- The apps build the session the server will make (`reopenedLocally` in `packages/client/src/lib/session-tabs.ts`: the
  same stretches as `reopenSession`, current from now, `pending`) and show it in front of the list
  (`sessionKeys.shown`), so a list read again meanwhile doesn't take it back. The server's session takes its place when
  it answers; the screen detects a switch by the tab (its chain's root), so that answer moves nothing.
- A conversation's switches go to the server one at a time, in order, and a switch passed by a later click before its
  turn is never sent. Which session is reopened is decided in its turn, from the tab's latest session then
  (`latestOfTab`), so a tab left and gone back to before the first answer keeps what was said in it.
- The server reads only the session it reopens and the one it makes (`listSessions`' `only`), not the whole list.

## Addendum 2026-12-17: a reopened session's use

The use beside the message box counted only the runs made after the last boundary. Going back to a tab is a boundary
too, so the tab read as unused and the button was gone until the agent answered again. The use is now the session's as
its messages are: its own stretch and the ones it carries (`runInSessionSql`, read by `conversationUsage`). A session
with no call yet still shows no button.

The context window in the same card, `/context` and `/compact` never found the main conversation's CLI session: they
looked for a `brain_sessions` row with no thread root, and every row has the root of the run that started it. They now
find it by its runs (`loadLatestConversationBrainSession`): answered in the main conversation, not in a thread nor in
the background, and made since the boundary. A reopened session shows its use with no context window until the next
turn, since that turn starts a new CLI session.

## Addendum 2026-12-18: each tab keeps its own work

A question asked in one tab was answered in another. A run asked a colleague (`ask_agent`) and finished; the person
switched tabs and asked something else; the colleague's answer came back as a notice with no run of its own, so it
counted as the tab in front, joined the run working there, and that run answered the other tab's question. A
`say_now` line of a run still at work in a tab left behind showed in the new one for the same reason.

Work now follows its tab, as T3 Code keeps each thread to itself:

- A message counts as its run's (`sessionRunSql`, the client's `sessionRunOf`): its `agent_run_id`, else the run of a
  `say_now` line (`meta.sayNow.runId`), else the run a notice was delivered for (`meta.sessionRun`, written by
  `deliverNotice`'s `forRun`). Held runs keep these in their own session like their replies.
- A notice for a run whose tab is not in front is held in that tab (`holdInTabOf`, `holdForMessage`): the run id is
  added to `held_run_ids` of every session made after the tab's latest one, so the tab, opened again, shows it. In
  `startOrJoinRun` such a notice never joins the run at work in front: it starts or wakes a run of its own, held there
  too, which reads the other tab's conversation (`sessionWindowOfRun`: the window walked back past the sessions that
  hold it).
- A run held back joins only messages of its own tab (`inSessionOf`'s third argument), and the tab in front never
  counts it as at work (`inCurrentSession`).
- "# Earlier sessions here" says each is another tab and is not to be answered unless the person asks, and leaves out
  the stretches the tab already carries.
- A new CLI session of a tab (another AI, the tab opened again) reads its compacted stretches first
  (`tabCompacted`), when the newest messages don't hold the whole tab (doug-0092 addendum 2026-12-18).

## Addendum 2026-12-20 — Parallel agent conversations

Web, desktop and the browser panel open separate agent DMs. Existing shared history stays in the original web DM.
Person-to-person DMs keep their address everywhere. Boot, reconnect and the saved snapshot use the same surface
as opening the DM. Older native panels identify themselves through their extension origin.

The tab strip creates a private DM channel for each new tab. Its stable channel ID scopes messages, drafts, live
events, runs and model context. The directory lists those channels under one agent. Switching or closing a tab
only changes the local selection. Each window remembers its selection and a fresh window restores the last choice
on that device. Historical stretches in the original channel keep their existing continuation and naming rules.
The native browser panel continues to use one thread per task inside its own DM.

## Addendum 2026-12-21: isolated historical tab summaries/memory and desktop shared-conversation option

1. **Tab isolation for compacted summaries and memory.** In conversations using session boundaries (`conversation_sessions`),
   `earlierSessionsBlock` filters closed summaries to the current run's tab (`SessionWindow.tab`), so summaries and open
   items ("Still open") from other tabs never bleed into the current tab. Session compaction scopes distilled items and
   summaries to `${channelId}:tab:${tab}`, which `retrieveForRun` filters to the active tab while explicit `search_context`
   still finds them across tabs. Legacy un-tabbed compaction `open_question` items are also excluded from automatic
   injection across tabs.
2. **Desktop app option for shared agent conversations** (gone, see the next addendum). In the desktop app (`Settings › Account`), a device preference
   (`agentes.desktop.dmMode`: `"separate"` default vs `"shared"`) lets a person choose whether agent DMs stay on the
   desktop surface (`x:desktop`) or open the same conversation as web and mobile (no surface suffix), applied consistently
   to boot prefetch, the API client and the IndexedDB snapshot store.

## Addendum 2026-12-21 (2): one conversation on the web, the desktop and the phone

A person who talked to an agent in the desktop app found nothing of it on the phone, nor the other way round: the
desktop had conversations of its own (addendum 2026-12-20) and the option to share them was off and hidden in the
settings. Tabs opened with "+" were not on the phone either. An agent's conversation is one, wherever it is opened:

1. **The desktop opens the web's and the phone's conversation.** Its own surface and the option of item 2 above are
   gone. The routes still take `surface: "desktop"` from an app installed before and answer with the shared
   conversation. The browser extension keeps its own (doug-0078).
2. **What was said there stays.** At boot (`EXTRA_COLUMNS`) a desktop conversation becomes the agent's conversation
   when it is the only one, else one of its tabs; its own tabs become the agent's tabs.
3. **`GET …/dms` carries each agent's tabs** (`tabs`, the 20 opened last, with their last message and unread count)
   under its one row. The phone's row speaks of the conversation in front and opens it (`frontOf`: the unread one said
   to last, else the one said to last), counts the unread of all of them, and lists the others in "Sessões
   anteriores". "+" on the phone still starts a session in the agent's own conversation, which every app follows, and
   leaves the tab on show for it.
4. **A new window opens on the conversation said to last** (`lastAt` in `GET …/dms/{agentId}/tabs`), whichever device
   it was said on. The window keeps its own choice from then on. The tab directory is read again when a tab is opened
   or written in elsewhere.

## Addendum 2026-12-21 (3): a conversation's link opens that conversation, in the app

Someone whose conversations had been split asked the agent for the earlier one. It sent the link, which opened in the
browser instead of the app, and nothing told either of them where earlier conversations are.

1. **`/c/<channel>` opens the conversation it names.** On the web and the desktop a link, a notice or a search hit to an
   agent's tab opens the agent's DM with that tab in front (`OpenDm` in `ChannelPage.tsx`, `frontDmTab`), and one to the
   agent's own conversation leaves the tab that was in front. Every place that asks whose DM a channel is counts the
   tabs (`dmOfChannel`).
2. **A link to a page of a workspace the person is in opens in place**, at whatever address of the server it was
   written with (`atThisServer`, by the workspace's id): a server answers at several, and an agent writes the one it
   knows. Never a new tab, nor the browser outside the desktop app or the phone.
3. **The help says how to go back** (`conversations` in the help pages, which agents read with `product_help`).

## Addendum 2026-12-21 (4): the conversations on a phone's browser

The web on a phone listed the Doug, the clients' rooms, the groups and the team, never the conversations with one agent
or person: reaching one took four presses. And the web's lists still read an agent's own conversation alone, so one held
in a tab showed an old date and no unread count.

1. **Conversas on a narrow window has "Mensagens diretas"**, under Fixado and before the rest: one row per agent and
   person talked to, latest first, with the last line, when, and what is unread. Eight show, and any with something
   unread; "Ver tudo" shows the rest. The other parts stay as they were.
2. **Every list reads an agent as one row** (`frontRow` in `packages/client/src/lib/dm-tabs.ts`): the line, the time and
   the order are the front conversation's, the count is of all of them, and marking it read clears them all. This holds
   for the sidebars, Início, the tab bar's count, the window's title and the Mac's list.
3. **A row opens what it says**: on the phone's browser, the conversation in front. In the sidebar the window keeps its
   own choice of tab, but one with something unread comes to the front.
