# doug-0111: Gestão de projetos is the team's, the Portal is the client's

Date: 2026-12-02. Status: accepted.

"Portal" named two places: the team's board in this app and the page where a client approves posts. People and agents
mixed them up.

1. **Names.** The team's place is **Gestão de projetos** ("Gestão" in menus; "Project management" and "Management" in
   English). **Portal** is only the client's approval page. A client's board shows Cronograma, Materiais and Tarefas
   (the work by stage).
2. **Agents.** Every agent of a workspace that uses the board reads `PORTAL_NAMES_BLOCK`
   (`packages/engine/src/approval-portal-names.ts`): what each name means, which tools act on which, and that an older
   text saying "portal interno", or "Portal" about cards and schedules, means Gestão.
3. **What keeps its name.** Tool names (`portal_board`…), addresses (`/org/<org>/portal`), tables and code: skills,
   memories, saved links and the phone builds already out read them.
4. **New client, new project.** "Novo" beside "Subir para aprovação" makes a board
   (`POST …/portal/clients`, `makePortalBoard`, `portal_client_settings.made_as`), listed while empty. A project starts
   on the production board (ADR 9001 §21). On a server that keeps its own portal the client's link is made too; a
   bridge's portal makes its own clients, and the dialog says so.
