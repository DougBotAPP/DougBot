import { and, type Database, desc, type Executor, eq, schema, sql } from "@dougbot/db";
import type { StudioAction, StudioStart, StudioSummary } from "@dougbot/ui/app-api";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { checkGuardrailPause } from "./guardrails";
import { requirePermission } from "./organizations";
import { enqueue, type JobHandler } from "./outbox";
import { assertCanWork } from "./standing";
import {
  blankStudio,
  checkLocks,
  clientKey,
  editBoard,
  isRunning,
  masterOf,
  masterReview,
  projectView,
  type StudioRow,
  type StudioWork,
  scope,
  studioEdit,
  studioStart,
  workOf,
} from "./studio-project";
import { advanceStudio, type StudioDeps } from "./studio-worker";

export { studioBoard, studioEdit, studioMetrics, studioStart } from "./studio-project";
export const STUDIO_JOB = "video.studio";
const table = schema.videoProductions;
const stale = () => new ConflictError("This production has changed. Open the latest version.");
async function lookup(db: Executor, orgId: string, userId: string, id: string) {
  const [row] = await db
    .select()
    .from(table)
    .where(scope(orgId, userId, id));
  if (!row) throw new NotFoundError();
  return row;
}
export async function listStudio(db: Database, orgId: string, userId: string): Promise<StudioSummary[]> {
  await requirePermission(db, userId, orgId, "read");
  const rows = await db
    .select({
      id: table.id,
      revision: table.revision,
      createdAt: table.createdAt,
      updatedAt: table.updatedAt,
      title: sql<string | null>`${table.state}->>'title'`,
      client: sql<string | null>`${table.state}->>'client'`,
      stage: sql<StudioSummary["stage"] | null>`${table.state}->>'stage'`,
      cadence: sql<StudioSummary["cadence"] | null>`${table.state}->>'cadence'`,
      nextAt: sql<string | null>`${table.state}->>'nextAt'`,
    })
    .from(table)
    .where(scope(orgId, userId))
    .orderBy(desc(table.updatedAt))
    .limit(200);
  return rows.map((row) => ({
    id: row.id,
    revision: row.revision,
    title: row.title ?? "",
    client: row.client ?? "",
    stage: row.stage ?? "planning",
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    cadence: row.cadence ?? "off",
    ...(row.nextAt ? { nextAt: row.nextAt } : {}),
  }));
}
export async function getStudio(db: Database, orgId: string, userId: string, id: string) {
  await requirePermission(db, userId, orgId, "read");
  return projectView(db, await lookup(db, orgId, userId, id));
}
async function scheduleJob(db: Executor, row: StudioRow, runAt?: Date) {
  const { id, orgId, userId, revision } = row;
  await enqueue(db, {
    orgId,
    kind: STUDIO_JOB,
    payload: { id, userId, revision },
    dedupeKey: `studio/${id}/${revision}`,
    ...(runAt ? { runAt } : {}),
  });
}
async function insertProject(db: Executor, orgId: string, userId: string, input: StudioStart, automatic = false) {
  const state = blankStudio(input, automatic);
  const [row] = await db
    .insert(table)
    .values({ orgId, userId, clientKey: clientKey(input.client), state: { ...state } })
    .returning();
  if (!row) throw new Error("Missing studio project");
  await scheduleJob(db, row);
  return row;
}
export async function startStudio(db: Database, orgId: string, userId: string, raw: unknown) {
  await requirePermission(db, userId, orgId, "assign_work");
  await requirePermission(db, userId, orgId, "upload_files");
  await assertCanWork(db, orgId);
  const parsed = studioStart.safeParse(raw);
  if (!parsed.success) throw new ValidationError("Check your production settings.");
  const row = await db.transaction((tx) => insertProject(tx, orgId, userId, parsed.data as StudioStart));
  return projectView(db, row);
}

async function bookNext(db: Executor, row: StudioRow, nextAt: string) {
  await enqueue(db, {
    orgId: row.orgId,
    kind: STUDIO_JOB,
    payload: { id: row.id, userId: row.userId, nextAt },
    runAt: new Date(nextAt),
    dedupeKey: `studio/schedule/${row.id}/${row.revision}`,
  });
}
// Each worker result and the job picking up where it left off are a single operation.
// A stopped or obsolete attempt cannot overwrite the user's new settings.
async function replace(db: Executor, row: StudioRow, w: StudioWork) {
  const [saved] = await db
    .update(table)
    .set({ revision: row.revision + 1, updatedAt: new Date(), state: { ...w } })
    .where(and(scope(row.orgId, row.userId, row.id), eq(table.revision, row.revision)))
    .returning();
  if (!saved) throw stale();
  return saved;
}
async function transition(db: Database, row: StudioRow, w: StudioWork, delayMs = 0) {
  return db.transaction(async (tx) => {
    const saved = await replace(tx, row, w);
    if (isRunning(w)) await scheduleJob(tx, saved, new Date(Date.now() + delayMs));
    return saved;
  });
}

async function userAction(db: Database, row: StudioRow, w: StudioWork, a: StudioAction) {
  const { orgId } = row;
  if (a.kind === "stop") {
    if (!isRunning(w)) throw stale();
    w.resume = w.stage;
    w.stage = "stopped";
    return;
  }
  if (isRunning(w)) throw stale();
  if (a.kind === "metrics") {
    const master = masterOf(w);
    if (!master || (a.metrics.dropAtMs ?? 0) > master.durationMs)
      throw new ValidationError("Choose a point in the published cut.");
    w.metrics = a.metrics;
    return;
  }
  if (a.kind === "schedule") {
    if (a.cadence !== "off") await requirePermission(db, row.userId, orgId, "manage_routines");
    if (a.cadence === "off") {
      delete w.nextAt;
    } else {
      if (w.input.sources.length || !w.board || !a.firstAt || Date.parse(a.firstAt) <= Date.now())
        throw new ValidationError("Choose a future start for a storyboard series.");
      w.nextAt = a.firstAt;
    }
    w.cadence = a.cadence;
    return;
  }
  if (a.kind === "retry") {
    if (!w.resume || !["failed", "stopped"].includes(w.stage)) throw stale();
    w.stage = w.resume;
    delete w.resume;
  } else if (a.kind === "replan" || a.kind === "local") {
    if (masterOf(w) || w.spent || w.pending || (a.kind === "local" && !w.input.sources.length)) throw stale();
    if (a.kind === "local") {
      w.input.mode = "local";
      delete w.input.fromReview;
    }
    w.stage = "planning";
    w.clips = [];
    delete w.board;
    delete w.frames;
    delete w.framesOnly;
    delete w.prices;
    delete w.resume;
    delete w.jobKey;
  } else if (a.kind === "save" || a.kind === "quote") {
    if (!w.board) throw stale();
    await checkLocks(db, orgId, w, a.board);
    editBoard(w, a.board);
    if (a.skipPreviews && !a.framesOnly && a.kind === "quote") w.skipPreviews = true;
    if (a.framesOnly) {
      if (w.input.sources.length || masterOf(w) || w.clips.some(Boolean) || a.kind !== "quote")
        throw new ValidationError("Preview the storyboard before video production.");
      w.frames ??= w.clips.map(() => null);
      if (w.frames.every(Boolean)) throw new ConflictError("The storyboard frames are ready.");
      w.framesOnly = true;
    }
    w.stage = a.kind === "quote" ? "quoting" : "draft";
  } else if (a.kind === "produce") {
    if (
      !!w.framesOnly !== !!a.framesOnly ||
      w.stage !== "quoted" ||
      !w.board ||
      !w.prices ||
      w.prices.length !== w.board.scenes.length ||
      w.prices.reduce((n, q) => n + (q?.credits ?? 0), 0) !== a.credits
    )
      throw stale();
    await checkLocks(db, orgId, w, w.board);
    w.jobKey = crypto.randomUUID();
    w.stage = w.framesOnly || w.clips.some((c) => !c) ? "generating" : "rendering";
  } else if (a.kind === "derive") {
    const review = await masterReview(db, orgId, w);
    if (
      !review ||
      review.status === "archived" ||
      masterOf(w)?.version !== review.version ||
      !review.scenes[a.scene] ||
      (a.format === "translation" && !a.language)
    )
      throw new ValidationError("Choose an existing cut and scene.");
    delete w.resume;
    delete w.submission;
    w.derivativeScenes = review.scenes;
    w.derivative = a;
    w.stage = "rendering";
  }
  delete w.error;
}
export async function actStudio(db: Database, orgId: string, userId: string, id: string, raw: unknown) {
  const parsed = studioEdit.safeParse(raw);
  if (!parsed.success) throw new ValidationError("Check the production action.");
  const a = parsed.data.action as StudioAction;
  const stopping = a.kind === "stop" || (a.kind === "schedule" && a.cadence === "off");
  await requirePermission(db, userId, orgId, stopping ? "read" : "assign_work");
  if (!stopping) await assertCanWork(db, orgId);
  const row = await lookup(db, orgId, userId, id);
  if (row.revision !== parsed.data.revision) throw stale();
  const w = workOf(row);
  await userAction(db, row, w, a);
  const saved =
    a.kind === "schedule"
      ? await db.transaction(async (tx) => {
          const saved = await replace(tx, row, w);
          if (w.nextAt) await bookNext(tx, saved, w.nextAt);
          return saved;
        })
      : await transition(db, row, w);
  return projectView(db, saved);
}

// Recurrences create fresh boards, never inherit an approval, spend video credits or publish.
// Missed dates coalesce into one episode instead of a backlog of paid model calls.
async function nextEpisode(db: Database, row: StudioRow, due: string) {
  const w = workOf(row);
  if (!w.board || w.nextAt !== due || w.cadence === "off" || Date.parse(due) > Date.now()) return;
  const paused = await checkGuardrailPause(db, row.orgId, { personWaiting: false });
  const step = (w.cadence === "daily" ? 1 : 7) * 86400000;
  const advance = Math.max(1, Math.floor((Date.now() - Date.parse(due)) / step) + 1);
  const next = new Date(Date.parse(due) + advance * step).toISOString();
  w.nextAt = next;
  const brief =
    w.input.language === "pt"
      ? "Escreva o próximo episódio. Continue a história sem repetir o anterior."
      : "Write the next episode. Continue the story without repeating the previous episode.";
  const latest = w.lastEpisode
    ? await db
        .select()
        .from(table)
        .where(scope(row.orgId, row.userId, w.lastEpisode))
        .limit(1)
    : [];
  const board = (latest[0] && workOf(latest[0]).board) ?? w.board;
  await db.transaction(async (tx) => {
    if (!paused)
      w.lastEpisode = (
        await insertProject(
          tx,
          row.orgId,
          row.userId,
          {
            ...w.input,
            mode: "plan",
            bible: board.bible,
            brief: [brief, due.slice(0, 10), w.input.brief.slice(0, 2600), board.title, board.summary.slice(0, 900)]
              .join("\n")
              .slice(0, 4000),
          },
          true,
        )
      ).id;
    const saved = await replace(tx, row, w);
    await bookNext(tx, saved, next);
  });
}

export function studioWorker(deps: StudioDeps): JobHandler {
  const db = deps.reviews.db;
  return async (job, ctx) => {
    const { id, userId, revision, nextAt } = job.payload;
    const orgId = job.orgId;
    if (!orgId || typeof id !== "string" || typeof userId !== "string") return;
    const row = await lookup(db, orgId, userId, id).catch((e) => {
      if (!(e instanceof NotFoundError)) throw e;
    });
    if (!row) return;
    if (typeof nextAt === "string") {
      if (workOf(row).nextAt !== nextAt) return;
      // A scheduled draft must not invalidate an in-flight paid request.
      if (isRunning(workOf(row))) {
        await enqueue(db, {
          orgId,
          kind: STUDIO_JOB,
          payload: { id, userId, nextAt },
          runAt: new Date(Date.now() + 60000),
          dedupeKey: `studio/defer/${job.id}`,
        });
        return;
      }
      try {
        await requirePermission(db, userId, orgId, "manage_routines");
        await requirePermission(db, userId, orgId, "assign_work");
        await assertCanWork(db, orgId);
      } catch (e) {
        if (!(e instanceof ForbiddenError)) throw e;
        const w = workOf(row);
        delete w.nextAt;
        w.cadence = "off";
        await transition(db, row, w);
        return;
      }
      await nextEpisode(db, row, nextAt);
      return;
    }
    const w = workOf(row);
    if (revision !== row.revision || !isRunning(w)) return;
    const stage = w.stage;
    const current = async () => {
      if (ctx.owned && !(await ctx.owned())) return false;
      const [active] = await db
        .select({ revision: table.revision })
        .from(table)
        .where(scope(orgId, userId, id));
      return active?.revision === revision;
    };
    const cancel = new AbortController();
    const clock = setInterval(() => {
      void current()
        .then((valid) => {
          if (!valid) cancel.abort();
        })
        .catch(() => cancel.abort());
    }, 4000);
    try {
      await requirePermission(db, userId, orgId, "assign_work");
      await assertCanWork(db, orgId);
      if (await checkGuardrailPause(db, orgId, { personWaiting: !w.scheduled }))
        throw new ForbiddenError("Production is paused.");
      const delay = await advanceStudio(deps, row, w, current, cancel.signal);
      if (await current()) await transition(db, row, w, delay);
    } catch (e) {
      if (!(await current())) return;
      // A definite failure needs a new, explicit quote. A lost response must retry the same provider key.
      w.resume =
        stage === "generating" && e instanceof ConflictError && e.code === "studio.generation_failed"
          ? "quoting"
          : stage;
      if (w.resume === "quoting") {
        delete w.pending;
        delete w.jobKey;
        delete w.prices;
      }
      w.stage = "failed";
      w.error =
        e instanceof ValidationError || e instanceof ConflictError || e instanceof ForbiddenError
          ? e.message.slice(0, 300)
          : ((
              {
                planning: "Check the AI settings and source files.",
                quoting: "Check video models, reference and wallet.",
                generating: "Check the video provider and wallet.",
                rendering: "Check video files, voice settings and FFmpeg.",
              } as Record<string, string>
            )[stage] ?? "Production failed.");
      await transition(db, row, w);
      ctx.failed?.(e);
    } finally {
      clearInterval(clock);
    }
  };
}
