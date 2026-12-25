import type { CalendarEvent, Issue } from "../api/types";

export type DougCentralDayTask = Pick<Issue, "id" | "number" | "title" | "priority" | "dueDate"> & {
  orgId: string;
  status: "todo" | "in_progress" | "in_review";
  canComplete: boolean;
};

export type DougCentralDayEvent = Pick<CalendarEvent, "id" | "title" | "start" | "end" | "allDay"> & {
  orgId: string;
};

export interface DougCentralDay {
  tasks: DougCentralDayTask[];
  events: DougCentralDayEvent[];
  unavailable: string[];
}

export type DougCentralTaskRef = Pick<DougCentralDayTask, "orgId" | "id">;

export interface DougCentralDayApi {
  /** All open assignments, plus the events overlapping the person's local day [from, to) in UTC. */
  read(from: string, to: string): Promise<DougCentralDay>;
  completeTask(task: DougCentralTaskRef): Promise<DougCentralTaskRef>;
}
