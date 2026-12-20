/** One scheduling pool. All IDs and the explicit project grants come from the server. */
export interface DevelopmentProjectRef {
  orgId: string;
  projectId: string;
}

export interface DevelopmentProject extends DevelopmentProjectRef {
  /** Zero pauses new admissions without cancelling running missions. */
  capacity: number;
  /** A project with no authorized repositories cannot run anything. */
  repoIds: readonly string[];
}

export interface DevelopmentJob extends DevelopmentProjectRef {
  missionId: string;
  repoId: string;
  /** Canonical physical checkout identity across this pool, never a user-supplied path. */
  checkoutId: string;
  mode: "read" | "write";
}

export interface DevelopmentScheduleInput {
  capacity: number;
  projects: readonly DevelopmentProject[];
  /** Oldest first, with a stable tie-breaker. At most one admission per mission. */
  queued: readonly DevelopmentJob[];
  /** Include in-flight reservations, even after a project or grant was removed. */
  running: readonly DevelopmentJob[];
  afterProject?: DevelopmentProjectRef | null;
}

type Hold = "global_capacity" | "project_capacity" | "checkout_busy";
type Refusal = "invalid_job" | "project_denied" | "repo_denied" | "duplicate_mission";

export interface DevelopmentSchedule {
  selected: DevelopmentJob[];
  waiting: { job: DevelopmentJob; reason: Hold }[];
  rejected: { job: DevelopmentJob; reason: Refusal }[];
  /** Persist alongside the new reservations. Otherwise a busy project could win every free slot. */
  afterProject: DevelopmentProjectRef | null;
}

interface Lane {
  project: DevelopmentProject;
  repos: Set<string>;
  free: number;
  jobs: DevelopmentJob[];
  next: number;
}

function projectKey(ref: DevelopmentProjectRef) {
  return JSON.stringify([ref.orgId, ref.projectId]);
}

const missionKey = (job: DevelopmentJob) => JSON.stringify([job.orgId, job.missionId]);

function validId(id: string) {
  return typeof id === "string" && id.length > 0 && id.trim() === id;
}

function validJob(job: DevelopmentJob) {
  return (
    [job.orgId, job.projectId, job.missionId, job.repoId, job.checkoutId].every(validId) &&
    (job.mode === "read" || job.mode === "write")
  );
}

function checkCapacity(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Invalid development capacity");
}

function sharedRead(a: DevelopmentJob, b: DevelopmentJob) {
  return (
    a.mode === "read" &&
    b.mode === "read" &&
    a.orgId === b.orgId &&
    a.projectId === b.projectId &&
    a.repoId === b.repoId
  );
}

/**
 * A deterministic admission plan, not a lock or an execution grant. The dispatcher must reserve the
 * selected slots and advance the cursor under one pool lock, then recheck access before starting.
 * Readers can share a snapshot. A writer needs an empty checkout and later reads must let it drain.
 */
export function scheduleDevelopment(input: DevelopmentScheduleInput): DevelopmentSchedule {
  checkCapacity(input.capacity);
  const result: DevelopmentSchedule = {
    selected: [],
    waiting: [],
    rejected: [],
    afterProject: input.afterProject ?? null,
  };
  const lanes = new Map<string, Lane>();
  for (const project of input.projects) {
    checkCapacity(project.capacity);
    const key = projectKey(project);
    if (
      !validId(project.orgId) ||
      !validId(project.projectId) ||
      lanes.has(key) ||
      !Array.isArray(project.repoIds) ||
      !project.repoIds.every(validId)
    ) {
      throw new Error("Invalid or duplicate development project");
    }
    lanes.set(key, { project, repos: new Set(project.repoIds), free: project.capacity, jobs: [], next: 0 });
  }

  const missions = new Set<string>();
  const occupied = new Map<string, DevelopmentJob>();
  for (const job of input.running) {
    const previous = occupied.get(job.checkoutId);
    if (!validJob(job) || missions.has(missionKey(job)) || (previous && !sharedRead(previous, job))) {
      throw new Error("Inconsistent development reservations");
    }
    missions.add(missionKey(job));
    occupied.set(job.checkoutId, job);
    const lane = lanes.get(projectKey(job));
    if (lane) lane.free--;
  }

  // Mark followers before rotating lanes. A reader in another project may otherwise
  // extend a reservation forever by winning each round ahead of an older writer.
  const writing = new Set<string>();
  const behindWriter = new Set<DevelopmentJob>();
  for (const job of input.queued) {
    const lane = lanes.get(projectKey(job));
    if (!validJob(job)) result.rejected.push({ job, reason: "invalid_job" });
    else if (!lane) result.rejected.push({ job, reason: "project_denied" });
    else if (!lane.repos.has(job.repoId)) result.rejected.push({ job, reason: "repo_denied" });
    else if (missions.has(missionKey(job))) result.rejected.push({ job, reason: "duplicate_mission" });
    else {
      missions.add(missionKey(job));
      if (writing.has(job.checkoutId)) behindWriter.add(job);
      if (job.mode === "write" && lane.project.capacity > 0) writing.add(job.checkoutId);
      lane.jobs.push(job);
    }
  }

  // Rotate by key, not array index: project order can change, and the previous project may be gone.
  const keys = [...lanes.keys()].sort();
  const cursor = input.afterProject ? projectKey(input.afterProject) : "";
  const first = keys.findIndex((key) => key > cursor);
  const start = first < 0 ? 0 : first;
  const turns: Lane[] = [];
  for (const key of [...keys.slice(start), ...keys.slice(0, start)]) {
    const lane = lanes.get(key);
    if (lane?.jobs.length) turns.push(lane);
  }

  let free = input.capacity - input.running.length;
  const holds = new Map<DevelopmentJob, Hold>();
  // Each eligible lane gets one pick, then joins the next round. Each job is visited just once.
  for (const lane of turns) {
    while (lane.next < lane.jobs.length) {
      const job = lane.jobs[lane.next++];
      if (!job) continue;
      const previous = occupied.get(job.checkoutId);
      if (lane.free <= 0) holds.set(job, "project_capacity");
      else if (free <= 0) holds.set(job, "global_capacity");
      else if (behindWriter.has(job) || (previous && !sharedRead(previous, job))) {
        holds.set(job, "checkout_busy");
      } else {
        occupied.set(job.checkoutId, job);
        result.selected.push(job);
        const { orgId, projectId } = lane.project;
        result.afterProject = { orgId, projectId };
        lane.free--;
        free--;
        if (lane.next < lane.jobs.length) turns.push(lane);
        break;
      }
    }
  }
  // Preserve the incoming queue order, including when a blocked checkout was skipped.
  for (const job of input.queued) {
    const reason = holds.get(job);
    if (reason) {
      result.waiting.push({ job, reason });
      holds.delete(job);
    }
  }
  return result;
}
