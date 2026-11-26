# doug-0045: Simple mode by default, "Avançado" for the rest

Status: accepted. This instance's own. 2026-11-20. Builds on doug-0017 (lean agents), ADR 0159 (a personal
workspace's simpler view) and ADR 0184 (People holds the invitations). Web and desktop now (the desktop window shows the
web, ADR 0036); the phone in the addendum below.

## Context

The product is for small and medium companies, agencies and business owners with no technical background. An agent's
page, even lean (doug-0017), still opened on three actions, a checklist, what waits on someone, four facts and the day,
and Ajustes held about 25 cards. A team's settings listed six or seven entries with some 25 sections behind them. Most of
it is changed rarely, and much of it (rounds, twins, approval rules, databases, repositories, brakes, the access table)
means nothing to someone who only wants an agent to do a job.

## Decision

1. **Each person chooses, off by default.** "Mostrar opções avançadas" in Sua conta. It is kept as `advanced` in
   `organization_members.chat_prefs`, the jsonb that already holds each person's choices in a workspace on every device
   (how conversations look, Início's hidden sections, "Always send"). No new column and no migration: the stored value
   keeps only the keys this build knows (`chatPrefsOf`), the route validates it (`ChatPrefs` in the app API) and a
   change merges into what other devices saved. Per workspace, like the other choices there: an owner can see
   everything in one workspace and keep another simple.
2. **One rule for every app**, `packages/client/src/lib/simple-mode.ts`: `showsAdvanced`, the settings' short list and
   which entry holds which section in simple mode (`SIMPLE_SETTINGS`, `SIMPLE_SETTINGS_PARTS`), the agent's four
   blocks (`AGENT_SIMPLE_BLOCKS`) and the AI said exactly (`exactAi`, `exactAiLine`). A server from before the choice
   sends no `chatPrefs` and couldn't keep it, so there the screens stay as they were.
3. **An agent's page in simple mode shows four blocks** (`pages/agent/Front.tsx`): O que faz (its instructions, edited
   in place by admins, read by everyone else), Pode usar (its connected apps, and Conectar: for who may connect
   apps, the catalog and the same connect dialog as an agent's Connect card, doug-0039-connect-and-continue, right on
   the page, an app already connected opening who may use it; for an admin who may not, its access), IA (exact: "IA Claude · Modelo Opus 5.5 · Esforço alto", the effort only where its owner or an admin reads
   it and a model is chosen, and Trocar, the model picker) and Gasto (the month against its budget, or its plan's line,
   the same as Ajustes shows). A new agent's checklist and what waits on the viewer stay above them while there is
   any. Then "Avançado", which opens the rest of the front in place under the blocks (Ligar, Tarefas, Ajustes, who it
   answers to, its day; not a second line of what the blocks say), as on the phone: one step at a time, and Ajustes,
   the full page where everything else stays, one more. With the choice on, the page is doug-0017's front as it was.
4. **The settings in simple mode list four entries and Advanced**: Conta, Equipe (members, invitations and roles as its
   tabs), Apps conectados (the connectors alone) and Uso e plano (usage, with billing under it). Every other section the
   person may open is under Avançado, closed, at the end of the list. Who may open what (`allowed`) is unchanged; a
   member who can't manage roles sees no Cargos tab. Opening the settings with no section names the first entry, so they
   don't open inside Avançado. A personal workspace keeps its own short list (ADR 0159).
5. **Nothing is removed and every address still opens what it names.** `?tab=`, `?sec=` and `/settings/<section>`
   open the full page or the section whatever the choice; a section under Avançado opens with Avançado expanded.

## Consequences

- The words of the four entries and blocks are new keys (`simpleMode.*`); the existing sections keep their names in
  their own headers and tabs.
- "Simple" also names `simpleScreens` (how agents talk and what a message's details show, `agentStyle`). The two stay
  apart: one is about how much of an agent's work shows in the conversation, the other about how many settings show.
- Not done here: moving cards out of Ajustes. Ajustes is the place for
  everything, simple mode only decides what shows before it.

## Addendum 2026-11-20: the phone

The phone app reads the same rule (`packages/client/src/lib/simple-mode.ts`) and the same choice, so "Mostrar opções
avançadas" flipped on one device holds on the other.

- **The switch** is in Conta (`apps/mobile/src/features/me/AccountPage.tsx`), saved as it flips, with no row on a server
  that sends no `chatPrefs`.
- **The settings** (`WorkspaceScreen.tsx`): Conta, Equipe, Apps conectados and Uso e plano in one list, then Avançado, a
  screen of its own (`AdvancedScreen.tsx`) with every other section in the phone's groups and deleting the workspace.
  The list comes from the web's `settingsNav` with `SIMPLE_SETTINGS` (`simpleSections` in
  `apps/mobile/src/features/settings/logic.ts`). The phone has no tabs, so of `SIMPLE_SETTINGS_PARTS` it draws only
  Equipe's: Convites and Cargos are rows on the Members screen, for whoever opens them. Account's parts are rows of
  Você and the phone has no billing section, so those stay under Avançado. A personal workspace keeps its own list.
- **An agent's page** (`AgentProfileScreen.tsx`, `ProfileView.tsx`): the four blocks under the name, O que faz (Editar
  for who manages agents, a screen of its own, `agent-instructions/[id]`), Pode usar (Conectar opens the apps gallery,
  `/connectors`, as an agent's Connect card does, for who may connect apps; the access screen with that agent alone,
  `/settings/access?agent=`, for an admin who may not), IA (`exactAiLine`, Trocar for its owner and who manages agents) and
  Gasto (its share and its words, `spendWords`, tapping it opens its usage). Then Avançado, which opens the rest of the
  page in place (Ligar, Tarefas, Ajustes, who it answers to, its day): on the phone the rest is a short page, so it opens
  under the blocks instead of on another screen. Conversar stays at the foot either way.
- Every address still opens what it names.

## Addendum 2026-11-21: Modo Dev, the same choice, renamed and moved

With the redesign (docs/adr/doug-0055-redesign-vidro.md) the owner asked for a "Modo Dev": a per-person switch in
Ajustes › Geral that reveals a Desenvolvedor section with the technical settings, off by default, the other members
keeping the simple mode. It is this ADR's choice, renamed and moved; nothing about where it lives changes.

- **The same storage and rule.** Still `advanced` in `organization_members.chat_prefs`, still `showsAdvanced` in
  `packages/client/src/lib/simple-mode.ts` (`devModeOn` names it there). No new column, route or migration; a person who
  had "Mostrar opções avançadas" on has Modo Dev on.
- **The switch** moved from Sua conta to the end of Geral (`StartSection` in
  `apps/web/src/components/settings/SettingsLists.tsx`), and Desenvolvedor repeats it.
- **The settings list** is `SIMPLE_SETTINGS`, now the redesign's five: Geral (`start`, a list of the workspace's own
  pages), Pessoas e agentes, Apps conectados, IA e plano, Sua conta; Modo Dev adds Desenvolvedor (`DEV_SETTINGS`, its
  rows in `DEV_ROWS`). `SIMPLE_SETTINGS_PARTS` says which entry holds each section: the technical ones are
  Desenvolvedor's, and without Modo Dev they leave the list (no Avançado group in a team's workspace) and still open by
  their address, under Geral. Geral and Desenvolvedor are lists of rows (`LIST_ENTRIES`), not tabs. A personal
  workspace keeps its own list.
- **An agent's page** keeps following the choice (`showsAdvanced`): the four blocks without Modo Dev, everything with
  it.

## Addendum 2026-11-26: the lab's shape, by default

The owner: production is beautiful but heavy, and people get lost in it; the lab (the 0.79 web client) has far fewer
things to click and choose, and its experience is the one to have here, rebuilt on this app's kit, page by page. Its
layout was approved from a screenshot.

1. **One rule, `labShape`** (`packages/client/src/lib/simple-mode.ts`): a team's workspace where the person hasn't
   turned on Modo Dev. That is every person by default, since Modo Dev is off by default. Modo Dev keeps the full app
   as it was, a personal workspace keeps its own sidebar (ADR 0159), and a server from before the choice keeps
   everything. Nothing on the server changes, and no agent logic.
2. **The shell** (`apps/web/src/components/lab/LabShell.tsx`, `apps/web/src/lab.css`, set by the workspace's route as
   `html[data-shape="lab"]`):
   - **On the left, the conversations.** The workspace and its switcher on top (the workspaces of every account,
     adding one last) with the collapse. Under it a search over the list, with a filter (everything, agents, people,
     groups) and the round "+" (a new message, a new group, a new agent). Then Todas and Não lidas, with the order
     beside them, the Doug pinned as a tile, and Grupos and Pessoas, where people and agents are both conversations,
     each with its face, its time and its last line.
   - **The page** in one rounded pane.
   - **On the right, a slim rail of pages:** Início, Revisão and Portal where the workspace has them, Tarefas,
     Arquivos, Time, Rotinas, Memória and Uso, with "…" holding Agenda, WhatsApp, Painéis and Mídia. Below them sit
     the notifications, "+N" for the other workspaces, Apps (connectors), Ajuda and the person's face, whose menu
     holds their settings and Sair.
   - **On a phone,** the conversations are the drawer and the pages a row at its foot.
3. **Out of the navigation** (their addresses still open them, and nothing on the server is removed):
   - **Decisões** (`/waiting`) **and Pedidos de autorização** (`/approvals`): a decision is made on its card in the
     agent's conversation, and a waiting one is a notification. In this shape an approval's or a proposal's notice
     opens that conversation at the card (`openTarget`'s `inConversation`), and Home lists what waits, each row
     opening the conversation it waits in.
   - **Propostas de melhoria** (`/proposals`): a notification only. The proposals link under a card leaves.
   - **Quadros** (`/kanban`): the clients' portal covers the boards' use.
   - **Wiki** (`/wiki`): its pages are Memória's notes (below).
   - **Atividade dos agentes** (`/task-manager`): what works shows on Home and in each conversation.
   - The palette (⌘K) leaves these pages out too, and opens a note in Memória.
4. **The conversation's header is the lab's.** Who it is with as a pill. Then the conversation's sessions as tabs:
   the current one with its title, "+" that starts a new session in one click, and "⌄" listing the earlier ones,
   each reopened on a click. On the right, how the agent thinks (model · effort, its picker) and the side panel's
   toggle. The lab's session tabs map onto this instance's conversation sessions
   (docs/adr/doug-0056-conversation-sessions.md), not onto threads: a session already is what the lab's is. The agent
   starts fresh with its memory and skills, a computer brain starts a new CLI session (`sessionFor` never resumes
   across a boundary), and the session it closed is compacted into knowledge. The web had stopped drawing them, so the
   screen now shows the current session only (`inCurrentSession` in `ChannelPage.tsx`), and the
   `conversation.session` event reads the list again. Threads keep their place inside a conversation.
5. **Home is "Esperando por você"** (`pages/LabHome.tsx`): what needs the person's answer, what they haven't read,
   what is in review, the agents at work and today's routines, as plain lists, each row opening where it lives. With
   Modo Dev, Início stays.
6. **Memória is one page like a notes app** (`/org/{orgId}/memory`, `pages/MemoryNotesPage.tsx`): the notes on the
   left with a search, the open note on the right, `[[links]]` that open the note they name and, under a note, the
   notes that link to it. The team's notes are the wiki's pages, with the same store and the same rules (who writes,
   versions, what the agents read). What each agent learned reads as one note per agent. Every other memory screen
   stays at its address, out of the navigation.
7. **Light glass** (the owner: beautiful, light, easy, flowing; the full look weighs over a working day):
   - Real blur (10px, over a mostly opaque fill) only on what floats over moving content: menus, popovers, dialogs,
     toasts and the composer.
   - The fixed chrome (the conversations, the rail, the header's pill) is glass painted, not sampled: an opaque base,
     a faint top light and a 1px highlight, with no backdrop.
   - Content sits on solid panes. No glow around green, no grain, motion at 100 to 150ms. Reduced motion stops what
     moves (the kit's own rule, and the shell's moves here).
   - The resets name what they reset instead of matching every element (`*`), since a universal rule is matched on
     every style recalculation.
8. **Measured** in headless Chrome on the demo workspace, at 1280×800 with the CPU throttled 4×, averaging five runs
   back to back on the same host (a shared machine, so the absolute numbers move from run to run, the gap doesn't).
   Before is this branch's base, after is this addendum.

   | | before | after |
   | --- | --- | --- |
   | Scrolling a conversation (240 frames): frames per second | 30.6 | 48.3 |
   | frame time, 95th percentile | 103 ms | 67 ms |
   | frames over 50 ms | 29 | 13 |
   | style | 1220 ms | 802 ms |
   | paint | 417 ms | 278 ms |
   | raster | 508 ms | 381 ms |
   | compositing | 1412 ms | 962 ms |
   | Switching conversations (8 times): frames per second | 9.3 | 17.5 |
   | frame time, 95th percentile | 741 ms | 287 ms |
   | first frame after the click | 835 ms | 628 ms |
   | style | 1971 ms | 1755 ms |
   | paint | 474 ms | 471 ms |

   Switching is mostly the page's own script (12 to 16 s of it at 4×).
