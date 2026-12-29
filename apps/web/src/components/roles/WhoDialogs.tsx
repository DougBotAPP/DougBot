import type { Channel, OrgRoles, Person } from "@dougbot/client";
import { lazy, Suspense } from "react";

const LazyWhoCanBody = lazy(() => import("./WhoDialogsBody").then((m) => ({ default: m.WhoCanBody })));
const LazyWhoSeesBody = lazy(() => import("./WhoDialogsBody").then((m) => ({ default: m.WhoSeesBody })));

/** What a "Quem pode" dialog is about: the row, the levels it moves between, where it started, who starts ticked. */
export interface WhoCanState {
  row: string;
  /** The level the ticked cargos keep (1, or the computers' step Todos had). */
  keep: number;
  /** `everyone`'s level once only some cargos keep it (0, or a lower step). */
  low: number;
  everyone: boolean;
  ticked: Set<string>;
  /** The cargo the change started on, at exactly this level. */
  from?: { id: string; level: number };
}

/**
 * "Quem pode criar canais" (W4): guarded while closed and lazy-split so Roles settings never keeps closed dialog
 * hooks or computations mounted after close.
 */
export function WhoCanDialog({
  state,
  onClose,
  data,
  people,
}: {
  state: WhoCanState | null;
  onClose: () => void;
  data: OrgRoles;
  people: Person[];
}) {
  if (!state) return null;
  return (
    <Suspense fallback={null}>
      <LazyWhoCanBody key={state.row} state={state} onClose={onClose} data={data} people={people} />
    </Suspense>
  );
}

/**
 * "Quem vê #clientes" (W6): guarded while closed and lazy-split so `channelMembersQuery` unsubscribes on close.
 */
export function WhoSeesDialog({
  channel,
  start,
  onClose,
  data,
  people,
}: {
  channel: Channel | null;
  /** The cargos it starts with ticked, on "Só alguns cargos". */
  start: ReadonlySet<string>;
  onClose: () => void;
  data: OrgRoles;
  people: Person[];
}) {
  if (!channel) return null;
  return (
    <Suspense fallback={null}>
      <LazyWhoSeesBody key={channel.id} channel={channel} start={start} onClose={onClose} data={data} people={people} />
    </Suspense>
  );
}
