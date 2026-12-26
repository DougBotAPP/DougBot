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
