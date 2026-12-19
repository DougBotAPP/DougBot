# doug-0050. Boards (Quadros): every workspace's own Trello-like boards

- Status: Accepted
- Date: 2026-11-20
- Code: `packages/db/src/schema/kanban.ts` (`kanban_boards`, `kanban_lists`, `kanban_cards`, made by `EXTRA_COLUMNS` in `packages/db/src/client.ts`), `packages/engine/src/kanban.ts` (boards, lists, cards, comments, `KANBAN_LIMITS`), `packages/engine/src/kanban-tools.ts` (`createKanbanToolSource`), `packages/engine/src/tools/directory.ts` (`KANBAN_TOOLS`, group `kanban`), `packages/engine/src/tools/run-policy.ts` (area `kanban`), `apps/server/src/routes/app/kanban.ts`, `packages/client/src/kanban/*` (api, hooks, `KANBAN_TEMPLATES`, `moveCardIn`, `applyKanbanEvent`), the sidebar tool `kanban` (`packages/engine/src/sidebar-items.ts`, `packages/client/src/lib/sidebar-items.ts`), web `apps/web/src/pages/KanbanPage.tsx`, `KanbanBoardPage.tsx` (board and calendar views, `?card=`, `?view=calendar`), `apps/web/src/components/kanban/*` and routes `org.$orgId.kanban*`, phone `apps/mobile/src/features/kanban/*` and `app/(app)/kanban/*`

## Context

The approval portal (ADR 9001, doug-0031) has a strategic schedule: lists by week, cards with dates, labels, checklists and comments, which the team that runs it uses every day. It was one workspace's per server (every workspace has its own since doug-0214), its cards are social posts (reel, carousel, story) and each list belongs to a client of an agency, so nobody else can use it. People who create their own workspace for their own company asked for the same thing for themselves: a board to plan the month, an action board, a content calendar, named however they like, that everyone on their team creates and edits. Tarefas (issues) already has a board, but its columns are stages of a task an agent can pick up (to do, doing, done), not free lists such as weeks.

## Decision

1. **A tool of every workspace**: Quadros in the sidebar (`kanban`, in sight from the start in a team's workspace, in More in a personal one), and on the phone's tools. Any number of boards per workspace, each with free lists in order and cards in each list.
2. **Everyone edits**: every member who may post (`post`) sees and changes every board, list and card; a read-only guest only looks. No sharing per board: a board is the team's shared plan. Comments are anyone's to write and their author's alone to take back. Creating and deleting a board is in the audit log (`kanban.board_created`, `kanban.board_deleted`).
3. **A card**: title, description, due day (`YYYY-MM-DD`, read in the viewer's own day: late, soon), labels from its board (a name and one of the kit's colors; a label taken off the board leaves its cards), people and agents of the workspace, a checklist, comments and done. Positions are 0..n-1 within a list: a move rewrites the list it lands in, so the order never drifts.
4. **Templates are the app's words**: a new board starts blank or from a template (Cronograma estratégico by week, Quadro de ações, Calendário de conteúdo); the app sends the lists and labels named in the person's language, so the server stores only names.
5. **Live for everyone**: every change publishes `kanban.changed` to the workspace (`publishListChanged`), which reloads the boards on every screen; the apps move a card at once and put it back if the server refuses.
6. **Agents work on boards**: `list_boards`, `read_board`, `create_board`, `add_board_list`, `save_board_card` (add, change or move) and `comment_board_card`, built in for every agent of the workspace like the dashboards' tools, loaded when a run needs them (group `kanban`). They are internal changes people can undo (run-policy area `kanban`), so a routine may fill a board. Nothing an agent has deletes: removing a board, a list or a card stays with people.
7. **The portal is unchanged**: its schedule keeps its own tables and screens. Moving it onto boards is later work.

## Consequences

- The tables are this instance's own, outside the numbered migrations, like the others in `EXTRA_COLUMNS`, and every row carries its `org_id`.
- No per-board privacy: a team that needs a private board has none yet. Adding an audience later fits `AccessDialog` (ADR 0151) without changing the cards.
- Comments and checklists live in the card's row (JSON), as the portal's do: simple to read with the board, capped (`KANBAN_LIMITS`) so a card stays small.
- Notifications (a card given to someone, a date that arrives) are later work; today a person sees their cards on the board.
