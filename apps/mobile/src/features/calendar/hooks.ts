import { useCalendar } from "@dougbot/client";
import { startOfDay, toItems } from "@dougbot/client/lib/calendar";
import { useMemo } from "react";
import { useOrgId } from "../shared/hooks";
import { AGENDA_DAYS, agendaDays } from "./agenda";

/**
 * The workspace's calendar from today's midnight for `AGENDA_DAYS` days, as the web's items (`toItems`). Every reader
 * asks the same range, so the tile, the widget and the screen share one request (the cache is keyed by its start).
 */
export function useAgenda() {
  const orgId = useOrgId();
  const today = startOfDay(new Date());
  const day = today.getTime();
  const range = useMemo(() => {
    const from = new Date(day);
    const days = agendaDays(from);
    const end = new Date(day);
    end.setDate(end.getDate() + AGENDA_DAYS);
    return { from, days, fromIso: from.toISOString(), toIso: end.toISOString() };
  }, [day]);
  const query = useCalendar(orgId, range.fromIso, range.toIso);
  const items = useMemo(() => toItems(query.data), [query.data]);
  return { query, items, today: range.from, days: range.days };
}
