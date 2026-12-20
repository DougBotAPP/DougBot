import type { Mission } from "@dougbot/client";
import { useMission, useMissionList } from "@dougbot/client";
import { firstMission } from "@dougbot/client/dev";
import { useRouterState } from "@tanstack/react-router";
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
  const active = open.data?.missions ?? NONE;
  const ended = closed.data?.missions ?? NONE;
  const listed = asked ? [...active, ...ended].find((m) => m.id === asked) : undefined;
  const id = asked ?? firstMission(active)?.id ?? null;
  // The mission's own read: kept fresh by the socket, and there for a link to one the lists don't hold.
  const one = useMission(org.id, id);
  return {
    active,
    ended,
    id,
    mission: one.data ?? listed ?? active.find((m) => m.id === id) ?? null,
    pending: open.isPending || (id !== null && one.isPending && !listed),
    gone: asked !== undefined && one.isError && !listed,
    error: open.error,
    refetch: () => void open.refetch(),
  };
}
