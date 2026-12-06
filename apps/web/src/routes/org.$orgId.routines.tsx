import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { openSearch } from "@/lib/open-param";
import { RoutinesPage } from "@/pages/RoutinesPage";
import { ROUTINE_STATUSES, type RoutineStatusFilter, type RoutinesSearchState } from "@/pages/routines-search";

const isStatus = (v: unknown): v is RoutineStatusFilter =>
  typeof v === "string" && (ROUTINE_STATUSES as readonly string[]).includes(v);

/** Rotinas. `?open=<id>` opens a routine's details. */
export const Route = createFileRoute("/org/$orgId/routines")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { open?: string | number; status?: RoutineStatusFilter; q?: string; agent?: string; done?: boolean } => ({
    ...openSearch(search),
    status: isStatus(search.status) && search.status !== "all" ? search.status : undefined,
    q: typeof search.q === "string" && search.q ? search.q : undefined,
    agent: typeof search.agent === "string" && search.agent ? search.agent : undefined,
    done: search.done === true || search.done === "true" ? true : undefined,
  }),
  component: function Page() {
    const { status, q, agent, done } = Route.useSearch();
    const navigate = Route.useNavigate();
    return (
      <Main>
        <RoutinesPage
          urlSearch={{ status, q, agent, done }}
          onSearchChange={(next: Partial<RoutinesSearchState>) =>
            void navigate({
              replace: true,
              search: (s) => ({
                ...s,
                ...("status" in next ? { status: next.status && next.status !== "all" ? next.status : undefined } : {}),
                ...("q" in next ? { q: next.q || undefined } : {}),
                ...("agent" in next ? { agent: next.agent || undefined } : {}),
                ...("done" in next ? { done: next.done ? true : undefined } : {}),
              }),
            })
          }
        />
      </Main>
    );
  },
});
