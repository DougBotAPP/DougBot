import { dateOnly, toYmd } from "@dougbot/client/lib/format";
import { createFileRoute } from "@tanstack/react-router";
import { Main } from "@/components/Main";
import { openSearch } from "@/lib/open-param";
import { AgendaPage } from "@/pages/AgendaPage";
import { CalendarPage } from "@/pages/CalendarPage";

type AgendaSearch = { view?: "week" | "calendar"; open?: string | number; day?: string };

/**
 * The Agenda (docs/adr/doug-0222-agenda.md): Hoje, `?view=week` Semana, `?view=calendar` the calendar with every
 * event. `?open={eventId}&day={YYYY-MM-DD}` (an invitation's email) opens that event on its week, on the calendar.
 */
export const Route = createFileRoute("/org/$orgId/calendar")({
  validateSearch: (search: Record<string, unknown>): AgendaSearch => {
    const open = openSearch(search);
    // Only a day that exists ("2026-13-45" is an invalid date).
    const day = typeof search.day === "string" && toYmd(dateOnly(search.day)) === search.day ? search.day : undefined;
    // An event's link is the calendar's, and closing it stays there.
    const calendar = search.view === "calendar" || open.open !== undefined || search.day !== undefined;
    // Undefined, not left out: the router keeps a raw value that the check leaves out.
    return { ...open, view: calendar ? "calendar" : search.view === "week" ? "week" : undefined, day };
  },
  component: AgendaRoute,
});

function AgendaRoute() {
  const { view, day } = Route.useSearch();
  if (view === "calendar")
    return (
      <main className="shell__main shell__main--chat">
        <CalendarPage day={day} />
      </main>
    );
  return (
    <Main>
      <AgendaPage view={view ?? "today"} />
    </Main>
  );
}
