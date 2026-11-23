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
