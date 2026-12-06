export const ROUTINE_STATUSES = ["all", "active", "paused", "event"] as const;
export type RoutineStatusFilter = (typeof ROUTINE_STATUSES)[number];

export interface RoutinesSearchState {
  status?: RoutineStatusFilter;
  q?: string;
  agent?: string;
  done?: boolean;
}
