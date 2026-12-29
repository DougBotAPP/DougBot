import { keys } from "@dougbot/client/boot";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { MeetingsPage } from "@/pages/MeetingsPage";

type HubTab = "upcoming" | "library" | "insights";
const TABS: readonly HubTab[] = ["upcoming", "library", "insights"];

/** Reuniões (docs/adr/doug-0127-meetings-hub.md); `?tab=library|insights` opens that tab. */
export const Route = createFileRoute("/org/$orgId/meetings")({
  validateSearch: (search: Record<string, unknown>): { tab?: HubTab; session?: string } => ({
    session: typeof search.session === "string" && /^[a-f0-9-]{36}$/i.test(search.session) ? search.session : undefined,
    tab: TABS.includes(search.tab as HubTab) && search.tab !== "upcoming" ? (search.tab as HubTab) : undefined,
  }),
  loaderDeps: ({ search: { tab } }) => ({ tab }),
  loader: ({ context: { queryClient, api }, params: { orgId }, deps, cause }) => {
    const meetings = api.meetings;
    if (cause === "stay" || queryClient.getQueryData(keys.agents(orgId)) === undefined || !meetings) return;
    if (meetings.list) {
      void queryClient.prefetchQuery({
        queryKey: ["meetings", orgId, "list"] as const,
        queryFn: () => meetings.list(orgId, { limit: 10 }),
        staleTime: 8_000,
      });
    }
    const upcoming = meetings.upcoming;
    if ((!deps.tab || deps.tab === "upcoming") && upcoming) {
      void queryClient.prefetchQuery({
        queryKey: ["meetings", orgId, "upcoming"] as const,
        queryFn: () => upcoming.call(meetings, orgId),
        staleTime: 30_000,
      });
    }
  },
  component: MeetingsRoute,
});

function MeetingsRoute() {
  const { tab, session } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Main>
      <MeetingsPage
        key={session}
        session={session}
        tab={tab ?? "upcoming"}
        onTab={(next) => void navigate({ search: { tab: next === "upcoming" ? undefined : next }, replace: true })}
      />
    </Main>
  );
}
