import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { KanbanPage } from "@/pages/KanbanPage";

/** Quadros: the workspace's boards of lists and cards (docs/adr/doug-0050-boards.md). */
export const Route = createFileRoute("/org/$orgId/kanban/")({
  component: () => (
    <Main>
      <KanbanPage />
    </Main>
  ),
});
