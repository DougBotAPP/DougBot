import type { Mission } from "@dougbot/client";
import { useDevPull, useMission, useMissionList } from "@dougbot/client";
import { firstMission, withPull } from "@dougbot/client/dev";
import { useRouterState } from "@tanstack/react-router";
import { useMemo } from "react";
import { useOrg } from "@/components/org-context";

export const DEV_VIEWS = ["code", "split", "result"] as const;
export type DevView = (typeof DEV_VIEWS)[number];
export const devViewOf = (v: unknown) => DEV_VIEWS.find((x) => x === v);

const NONE: Mission[] = [];

/** The DEV area's missions and the one on screen, the same for its list and its page. */
export function useDevPlace() {
  const { org } = useOrg();
  const asked = useRouterState({ select: (s) => (s.location.search as { m?: string }).m });
  const open = useMissionList(org.id, { status: "open" });
  const closed = useMissionList(org.id, { status: "closed" });
  const listedOpen = open.data?.missions ?? NONE;
  const ended = closed.data?.missions ?? NONE;
  const listed = asked ? [...listedOpen, ...ended].find((m) => m.id === asked) : undefined;
  const id = asked ?? firstMission(listedOpen)?.id ?? null;
  // The mission's own read: kept fresh by the socket, and there for a link to one the lists don't hold.
  const one = useMission(org.id, id);
  const found = one.data ?? listed ?? listedOpen.find((m) => m.id === id) ?? null;
  // What the page reads of its pull request now, said by its row and its head too: never "Pronto" beside a conflict.
  const gh = useDevPull(org.id, found?.id).data;
  const active = useMemo(() => listedOpen.map((m) => (m.id === id ? withPull(m, gh) : m)), [listedOpen, id, gh]);
  return {
    active,
    ended,
    id,
    /** The one the address names; null while the page chose it. */
    asked: asked ?? null,
    mission: found && withPull(found, gh),
    pending: open.isPending || (id !== null && one.isPending && !listed),
    gone: asked !== undefined && one.isError && !listed,
    error: open.error,
    refetch: () => void open.refetch(),
  };
}
