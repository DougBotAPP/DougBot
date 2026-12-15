import { routinesQuery } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback } from "react";
import { Main } from "@/components/Main";
import { openSearch } from "@/lib/open-param";
import { RoutinesPage } from "@/pages/RoutinesPage";
import {
  ROUTINE_KINDS,
  ROUTINE_STATUSES,
  type RoutineKindTab,
  type RoutineStatusFilter,
  type RoutinesSearchState,
} from "@/pages/routines-search";

const isStatus = (v: unknown): v is RoutineStatusFilter =>
  typeof v === "string" && (ROUTINE_STATUSES as readonly string[]).includes(v);
const isKind = (v: unknown): v is RoutineKindTab =>
  typeof v === "string" && (ROUTINE_KINDS as readonly string[]).includes(v);

/** Rotinas. `?open=<id>` opens a routine's details. */
export const Route = createFileRoute("/org/$orgId/routines")({
  loader: ({ context: { queryClient, api }, params: { orgId }, cause }) => {
    if (cause !== "stay") void queryClient.prefetchQuery(routinesQuery(api, orgId));
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    open?: string | number;
    tab?: "details" | "runs";
    run?: string;
    status?: RoutineStatusFilter;
    kind?: RoutineKindTab;
    q?: string;
    agent?: string;
    done?: boolean;
  } => ({
    ...openSearch(search),
    tab: search.tab === "runs" || search.tab === "details" ? search.tab : undefined,
    run: typeof search.run === "string" && search.run ? search.run : undefined,
    status: isStatus(search.status) && search.status !== "all" ? search.status : undefined,
    kind: isKind(search.kind) && search.kind !== "all" ? search.kind : undefined,
    q: typeof search.q === "string" && search.q ? search.q : undefined,
    agent: typeof search.agent === "string" && search.agent ? search.agent : undefined,
    done: search.done === true || search.done === "true" ? true : undefined,
  }),
  component: function Page() {
    const { status, kind, q, agent, done, tab, run } = Route.useSearch();
    const navigate = Route.useNavigate();
    const changeSearch = useCallback(
      (next: Partial<RoutinesSearchState>) =>
        void navigate({
          replace: true,
          search: (s) => ({
            ...s,
            ...("status" in next ? { status: next.status && next.status !== "all" ? next.status : undefined } : {}),
            ...("kind" in next ? { kind: next.kind && next.kind !== "all" ? next.kind : undefined } : {}),
            ...("q" in next ? { q: next.q || undefined } : {}),
            ...("agent" in next ? { agent: next.agent || undefined } : {}),
            ...("done" in next ? { done: next.done ? true : undefined } : {}),
          }),
        }),
      [navigate],
    );
    return (
      <Main>
        <RoutinesPage urlSearch={{ status, kind, q, agent, done, tab, run }} onSearchChange={changeSearch} />
      </Main>
    );
  },
});
