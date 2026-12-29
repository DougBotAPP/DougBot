import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { type KanbanDirectoryTab, KanbanPage } from "@/pages/KanbanPage";

function kanbanIndexSearch(search: Record<string, unknown>): { tab?: KanbanDirectoryTab } {
  if (search.tab === "contacts" || search.tab === "companies") return { tab: search.tab };
  return {};
}

/** Quadros & CRM: boards, contacts and companies (docs/adr/doug-0050-boards.md, doug-0088). */
export const Route = createFileRoute("/org/$orgId/kanban/")({
  validateSearch: kanbanIndexSearch,
  loaderDeps: ({ search: { tab } }) => ({ tab }),
  loader: ({ context: { queryClient, api }, params: { orgId }, deps, cause }) => {
    const kanban = api.kanban;
    if (
      cause === "stay" ||
      queryClient.getQueryData(keys.agents(orgId)) === undefined ||
      (deps.tab && deps.tab !== "boards") ||
      !kanban?.list
    )
      return;
    void queryClient.prefetchQuery({
      queryKey: ["org", orgId, "kanban", "list"] as const,
      queryFn: async () => (await kanban.list(orgId)).boards,
      staleTime: 15_000,
    });
  },
  component: function Page() {
    const { tab } = Route.useSearch();
    return (
      <Main>
        <KanbanPage tab={tab ?? "boards"} />
      </Main>
    );
  },
});
