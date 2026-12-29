import { isDeepStrictEqual } from "node:util";
import { and, asc, desc, type Executor, eq, inArray, isNotNull, ne, schema, sql } from "@dougbot/db";
import type {
  StudioAction,
  StudioBoard,
  StudioProject,
  StudioScene,
  StudioStart,
  StudioSummary,
} from "@dougbot/ui/app-api";
import { storyboardFrames } from "@dougbot/ui/studio-frames";
import { z } from "zod";
import { ConflictError, ValidationError } from "./errors";
import { scenesOf } from "./video-review-scenes";

const { videoProductions: projects, videoReviews, videoReviewVersions, videoReviewNotes } = schema;
const clean = (n: number) =>
  z
    .string()
    .max(n)
    .regex(/^[^\0]*$/);
const aspect = z.enum(["16:9", "9:16", "1:1"]);
const language = z.enum(["pt", "en"]);
const time = z.number().int().min(0).max(21600000);
export const studioStart = z.strictObject({
  brief: clean(4000).trim().min(1),
  client: clean(120).trim(),
  language,
  aspect,
  preference: z.enum(["economy", "balanced", "quality"]),
  count: z.number().int().min(1).max(40),
  bible: clean(4000),
  sources: z.array(z.uuid()).max(20),
  fromReview: z.strictObject({ id: z.uuid(), version: z.number().int().positive() }).optional(),
  referenceId: z.uuid().optional(),
  team: z
    .strictObject({
      writer: z.uuid().optional(),
      director: z.uuid().optional(),
      editor: z.uuid().optional(),
      reviewer: z.uuid().optional(),
    })
    .optional(),
  mode: z.enum(["plan", "auto", "local"]),
  remember: z.boolean(),
  voice: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,100}$/)
    .optional(),
});
const scene = z.strictObject({
  label: clean(120).trim().min(1),
  prompt: clean(1500),
  seconds: z.number().positive().max(21600),
  camera: clean(400),
  narration: clean(500),
  caption: clean(200).optional(),
  sourceIndex: z.number().int().min(0).max(19).optional(),
  startMs: time.optional(),
  endMs: time.optional(),
  trimSilence: z.boolean().optional(),
});
export const studioBoard = z.strictObject({
  title: clean(200).trim().min(1),
  bible: clean(4000),
  summary: clean(4000),
  scenes: z.array(scene).min(1).max(200),
});
export const studioMetrics = z.strictObject({
  views: z.number().int().positive().max(1e12),
  retention: z.number().min(0).max(100),
  dropAtMs: time.optional(),
  notes: clean(500),
});
export const studioEdit = z.strictObject({
  revision: z.number().int().positive(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.enum(["save", "quote"]),
      board: studioBoard,
      framesOnly: z.boolean().optional(),
      skipPreviews: z.boolean().optional(),
    }),
    z.strictObject({
      kind: z.literal("produce"),
      credits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      framesOnly: z.boolean().optional(),
    }),
    z.strictObject({ kind: z.enum(["stop", "retry", "local", "replan"]) }),
    z.strictObject({
      kind: z.literal("derive"),
      format: z.enum(["short", "trailer", "translation"]),
      aspect,
      scene: z.number().int().min(0).max(199),
      language: language.optional(),
    }),
    z.strictObject({
      kind: z.literal("schedule"),
      cadence: z.enum(["daily", "weekly", "off"]),
      firstAt: z.iso.datetime().optional(),
    }),
    z.strictObject({ kind: z.literal("metrics"), metrics: studioMetrics }),
  ]),
});
export type StudioRow = typeof projects.$inferSelect;
export type StudioWork = Omit<StudioProject, "id" | "revision" | "createdAt" | "updatedAt" | "review"> & {
  // Private to the worker. Requests never get to supply generated file ids, prices or approvals.
  previous?: { board: StudioBoard; timing: schema.ReviewScene[]; clips: (string | null)[] };
  pins?: Record<string, number>;
  jobKey?: string;
  derivative?: Extract<StudioAction, { kind: "derive" }>;
  pending?: { at: number; since: number; generationId?: string };
  scheduled?: boolean;
  lastEpisode?: string;
  derivativeScenes?: schema.ReviewScene[];
  resolvedVoice?: string;
  skipPreviews?: boolean;
  resume?: StudioProject["stage"];
  submission?: {
    artifactId: string;
    coverId: string;
    durationMs: number;
    scenes: schema.ReviewScene[];
    prior?: schema.ReviewScene[];
    unchanged: number[];
  };
};
export function workOf(row: StudioRow) {
  return row.state as StudioWork;
}
export const isRunning = (w: StudioWork) => ["planning", "quoting", "generating", "rendering"].includes(w.stage);
export const masterOf = (w: StudioWork) => w.outputs.filter((o) => o.kind === "master").at(-1);
export const clientKey = (s: string) => s.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");
export const scope = (orgId: string, userId: string, id?: string) =>
  and(eq(projects.orgId, orgId), eq(projects.userId, userId), id ? eq(projects.id, id) : undefined);
export function summaryOf(row: StudioRow): StudioSummary {
  const w = workOf(row);
  return {
    id: row.id,
    revision: row.revision,
    title: w.title,
    client: w.client,
    stage: w.stage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    cadence: w.cadence,
    ...(w.nextAt ? { nextAt: w.nextAt } : {}),
  };
}
export function blankStudio(input: StudioStart, scheduled = false): StudioWork {
  if (input.fromReview && (input.mode !== "plan" || input.sources.length !== 1))
    throw new ValidationError("Choose one reviewed video.");
  if (input.mode !== "plan" && !input.sources.length) throw new ValidationError("Choose footage first.");
  return {
    input,
    title: input.brief.split("\n")[0]?.slice(0, 120) || input.brief.slice(0, 120),
    client: input.client,
    stage: "planning",
    cadence: "off",
    sources: [],
    memory: "",
    clips: [],
    spent: 0,
    outputs: [],
    scheduled,
  };
}

export async function masterReview(db: Executor, orgId: string, w: StudioWork, history = false) {
  const last = masterOf(w);
  if (!last) return;
  const [r] = await db
    .select({ v: videoReviewVersions, version: videoReviews.version, status: videoReviews.status })
    .from(videoReviews)
    .innerJoin(
      videoReviewVersions,
      and(
        eq(videoReviewVersions.orgId, orgId),
        eq(videoReviewVersions.reviewId, videoReviews.id),
        eq(videoReviewVersions.version, videoReviews.version),
      ),
    )
    .where(and(eq(videoReviews.orgId, orgId), eq(videoReviews.id, last.reviewId)));
  if (!r) return;
  const comments = await db
    .select({ body: videoReviewNotes.body, at: videoReviewNotes.atMs })
    .from(videoReviewNotes)
    .where(
      and(
        eq(videoReviewNotes.orgId, orgId),
        eq(videoReviewNotes.reviewId, last.reviewId),
        history ? undefined : eq(videoReviewNotes.version, last.version),
        isNotNull(videoReviewNotes.sentAt),
      ),
    )
    .orderBy(desc(videoReviewNotes.createdAt))
    .limit(12);
  return {
    status: r.status,
    version: r.version,
    scenes: scenesOf(r.v),
    notes: comments.map((c) => (c.at === null ? "" : `${(c.at / 1000).toFixed(1)}s · `) + c.body.slice(0, 350)),
  };
}
export async function projectView(db: Executor, row: StudioRow): Promise<StudioProject> {
  const w = workOf(row);
  const review = await masterReview(db, row.orgId, w);
  return {
    ...summaryOf(row),
    input: w.input,
    sources: w.sources,
    memory: w.memory,
    clips: w.clips,
    spent: w.spent,
    outputs: w.outputs,
    ...(w.frames ? { frames: w.frames } : {}),
    ...(w.framesOnly ? { framesOnly: true } : {}),
    ...(w.board ? { board: w.board } : {}),
    ...(w.metrics ? { metrics: w.metrics } : {}),
    ...(w.prices
      ? {
          prices: w.prices.map(
            (price) =>
              price && { model: price.model, quality: price.quality, seconds: price.seconds, credits: price.credits },
          ),
        }
      : {}),
    ...(w.error ? { error: w.error } : {}),
    ...(review
      ? {
          review: {
            status: review.version === masterOf(w)?.version ? review.status : "locked",
            notes: review.notes,
            scenes: review.scenes,
          },
        }
      : {}),
  };
}

// Keep examples of decisions, not a free-form profile inferred from someone else's uploads.
// Only a matching creator and named client can use a prior project's feedback.
export async function studioHistory(db: Executor, row: StudioRow) {
  const w = workOf(row);
  if (!w.input.remember || !row.clientKey) return "";
  const old = await db
    .select({
      aspect: sql<StudioWork["input"]["aspect"] | null>`${projects.state}->'input'->>'aspect'`,
      board: sql<StudioBoard | null>`${projects.state}->'previous'->'board'`,
      timing: sql<schema.ReviewScene[] | null>`${projects.state}->'previous'->'timing'`,
      outputs: sql<StudioWork["outputs"] | null>`${projects.state}->'outputs'`,
      metrics: sql<StudioWork["metrics"] | null>`${projects.state}->'metrics'`,
    })
    .from(projects)
    .where(
      and(
        scope(row.orgId, row.userId),
        eq(projects.clientKey, row.clientKey),
        ne(projects.id, row.id),
        sql`${projects.state} ? 'previous'`,
        sql`${projects.state}->'previous' <> 'null'::jsonb`,
        sql`${projects.state}->'input'->>'remember' = 'true'`,
      ),
    )
    .orderBy(desc(projects.updatedAt))
    .limit(12);
  const candidates = old.flatMap((prev) => {
    const master = Array.isArray(prev.outputs) ? prev.outputs.filter((o) => o.kind === "master").at(-1) : undefined;
    return prev.board && Array.isArray(prev.timing) && master
      ? [{ aspect: prev.aspect ?? "", board: prev.board, timing: prev.timing, metrics: prev.metrics, master }]
      : [];
  });
  if (!candidates.length) return "";
  const reviewIds = [...new Set(candidates.map((c) => c.master.reviewId))];
  const reviewRows = await db
    .select({
      id: videoReviews.id,
      version: videoReviews.version,
      status: videoReviews.status,
      scenes: videoReviewVersions.scenes,
      timeline: videoReviewVersions.timeline,
      qa: videoReviewVersions.qa,
    })
    .from(videoReviews)
    .innerJoin(
      videoReviewVersions,
      and(
        eq(videoReviewVersions.orgId, row.orgId),
        eq(videoReviewVersions.reviewId, videoReviews.id),
        eq(videoReviewVersions.version, videoReviews.version),
      ),
    )
    .where(and(eq(videoReviews.orgId, row.orgId), inArray(videoReviews.id, reviewIds)));
  const reviewById = new Map(reviewRows.map((r) => [r.id, r]));
  const matchedReviewIds = [
    ...new Set(
      candidates.flatMap((c) => {
        const r = reviewById.get(c.master.reviewId);
        return r && r.version === c.master.version && r.status !== "archived" ? [r.id] : [];
      }),
    ),
  ];
  if (!matchedReviewIds.length) return "";
  const ranked = db
    .select({
      reviewId: videoReviewNotes.reviewId,
      body: videoReviewNotes.body,
      at: videoReviewNotes.atMs,
      rn: sql<number>`row_number() over (partition by ${videoReviewNotes.reviewId} order by ${videoReviewNotes.createdAt} desc)`.as(
        "rn",
      ),
    })
    .from(videoReviewNotes)
    .where(
      and(
        eq(videoReviewNotes.orgId, row.orgId),
        inArray(videoReviewNotes.reviewId, matchedReviewIds),
        isNotNull(videoReviewNotes.sentAt),
      ),
    )
    .as("ranked");
  const commentRows = await db
    .select({ reviewId: ranked.reviewId, body: ranked.body, at: ranked.at })
    .from(ranked)
    .where(sql`${ranked.rn} <= 12`)
    .orderBy(asc(ranked.rn));
  const notesByReview = new Map<string, string[]>();
  for (const c of commentRows) {
    const formatted = (c.at === null ? "" : `${(c.at / 1000).toFixed(1)}s · `) + c.body.slice(0, 350);
    const list = notesByReview.get(c.reviewId);
    if (list) list.push(formatted);
    else notesByReview.set(c.reviewId, [formatted]);
  }
  const pt = w.input.language === "pt";
  const lines: string[] = [];
  for (const prev of candidates) {
    const r = reviewById.get(prev.master.reviewId);
    if (!r || r.version !== prev.master.version || r.status === "archived") continue;
    const scenes = scenesOf(r);
    const notes = notesByReview.get(r.id) ?? [];
    const { board, timing } = prev;
    const approved = board.scenes.filter(
      (_, i) =>
        r.status === "approved" ||
        (scenes[i]?.approved && scenes[i]?.startMs === timing[i]?.startMs && scenes[i]?.endMs === timing[i]?.endMs),
    );
    const items: string[] = [];
    if (approved.length) {
      items.push(
        (pt ? "Aprovado" : "Approved") +
          " · " +
          prev.aspect +
          " · " +
          approved
            .slice(0, 3)
            .map((s) => [s.label, s.camera, `${s.seconds}s`].filter(Boolean).join(" / "))
            .join(", "),
      );
      if (!w.input.bible) w.input.bible = board.bible;
    }
    if (notes.length) items.push(`${pt ? "Ajustes pedidos" : "Requested changes"} · ${notes.slice(0, 4).join(" / ")}`);
    const m = prev.metrics;
    if (m)
      items.push(
        (pt ? "Retenção" : "Retention") +
          " " +
          m.retention +
          "% · " +
          m.views +
          " views" +
          (m.dropAtMs !== undefined ? ` · ${pt ? "queda" : "drop"} ${m.dropAtMs / 1000}s` : "") +
          " · " +
          m.notes,
      );
    if (items.length) lines.push(`${board.title}\n${items.join("\n")}`);
    if (lines.length >= 5) break;
  }
  return lines.join("\n\n").slice(0, 4000);
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  if (!items.length) return [];
  signal?.throwIfAborted();
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed) {
      if (signal?.aborted) {
        if (!failed) {
          failed = true;
          firstError = signal.reason;
        }
        break;
      }
      const i = next++;
      if (i >= items.length) break;
      try {
        out[i] = await fn(items[i] as T, i);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        break;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (signal?.aborted) throw signal.reason;
  if (failed) throw firstError;
  return out;
}

export function unchangedScenes(w: StudioWork, b: StudioBoard) {
  const prev = w.previous;
  if (!prev) return [];
  return prev.board.scenes.flatMap((s, i) =>
    isDeepStrictEqual(s, b.scenes[i]) && prev.board.bible === b.bible ? [i] : [],
  );
}
export async function checkLocks(db: Executor, orgId: string, w: StudioWork, b: StudioBoard) {
  const master = masterOf(w);
  if (!master) return;
  const review = await masterReview(db, orgId, w);
  if (!review || master.version !== review.version || review.status === "archived" || review.status === "approved")
    throw new ConflictError("This cut has been approved, archived or replaced.");
  const identical = unchangedScenes(w, b);
  const prior = w.previous;
  if (
    !prior ||
    prior.timing.length !== b.scenes.length ||
    review.scenes.length !== prior.timing.length ||
    review.scenes.some((s, i) => s.startMs !== prior.timing[i]?.startMs || s.endMs !== prior.timing[i]?.endMs)
  )
    throw new ConflictError("The scene boundaries changed in Review.");
  if (review.scenes.some((s, i) => s.approved && !identical.includes(i)))
    throw new ConflictError("Reopen the approved scene in Review first.");
  return review.scenes;
}
export function validateBoard(w: StudioWork, b: StudioBoard) {
  let total = 0;
  if (!w.sources.length && b.scenes.length > 40) throw new ValidationError("Use up to 40 generated scenes.");
  for (const s of b.scenes) {
    if (w.sources.length) {
      const f = s.sourceIndex === undefined ? null : w.sources[s.sourceIndex];
      const start = s.startMs ?? 0,
        end = s.endMs ?? f?.durationMs ?? 0;
      if (!f || end > f.durationMs || end <= start)
        throw new ValidationError("Check the source and time range of each clip.");
      total += end - start;
    } else {
      if (
        s.sourceIndex !== undefined ||
        s.startMs !== undefined ||
        s.endMs !== undefined ||
        !s.prompt.trim() ||
        !Number.isInteger(s.seconds) ||
        s.seconds < 3 ||
        s.seconds > 10
      )
        throw new ValidationError("Give each shot a prompt and 3–10 seconds.");
      total += s.seconds * 1000;
    }
  }
  if (total > 21600000) throw new ValidationError("Use up to six hours per production.");
}
function visual(s: StudioScene) {
  return [s.prompt, s.camera, s.seconds];
}
export function editBoard(w: StudioWork, b: StudioBoard) {
  validateBoard(w, b);
  const old = w.board;
  const prev = w.previous;
  delete w.framesOnly;
  delete w.skipPreviews;
  if (w.frames) w.frames = storyboardFrames(w, b);
  w.clips = b.scenes.map((s, i) => {
    if (s.sourceIndex !== undefined) return w.input.sources[s.sourceIndex] ?? null;
    const same = (board?: StudioBoard) =>
      board && board.bible === b.bible && board.scenes[i] && isDeepStrictEqual(visual(board.scenes[i]), visual(s));
    return (same(old) && w.clips[i]) || (same(prev?.board) && prev?.clips[i]) || null;
  });
  w.board = b;
  w.title = b.title;
  delete w.prices;
  delete w.derivativeScenes;
  delete w.derivative;
  delete w.submission;
  delete w.jobKey;
  delete w.pending;
  delete w.resume;
}
