import { and, eq, inArray, ne, schema } from "@dougbot/db";
import { addShape, readShapes, updateShape } from "@dougbot/live";
import type * as Y from "yjs";
import type { ArtifactActor } from "./artifacts";
import { recordAudit } from "./audit";
import { putAsset } from "./live/assets";
import { createLiveFile } from "./live/create";
import type { LiveDocs } from "./live/docs";
import { reviewVersionFile, type VideoReviewDeps } from "./video-reviews";

const { videoReviews, videoReviewVersions } = schema;
type DesignBoardRef = schema.DesignBoardRef;

/*
 * A design piece's canvas (docs/adr/doug-0010-design-review.md, addendum 2026-12-09 part 3): every version the agent
 * sends lands on one live canvas as a frame of its slides, the newest under the one before, so the team sees how the
 * piece moved; an option of the piece (`option_of`) is a column to its right on the same canvas, and approving one
 * option archives the others still open. The canvas is an ordinary Drive file in the review's conversation: people
 * draw, note and move things on it like on any other. Placing is best effort: a canvas that can't be written never
 * holds a review back.
 */

/** A slide's width on the canvas. */
export const BOARD_SLIDE_W = 270;
/** Slides in a row of a frame; a longer carousel wraps. */
export const BOARD_ROW = 10;
const GAP = 24;
const PAD = 32;
/** Between one version's frame and the next, and between options. */
const VERSION_GAP = 96;
const OPTION_GAP = 160;
/** The largest slide picture put on a canvas (the live files' own limit is higher). */
const SLIDE_BYTES = 15 * 1024 * 1024;
/**
 * A frame's fill once its version is approved, and once its option lost to another: the canvas palette's soft green and
 * gray, which the dark theme swaps for its own deep tones (`SOFT` in the web's canvas palette).
 */
export const APPROVED_FILL = "#d4efd7";
export const SET_ASIDE_FILL = "#ebebe8";
/** Before the approved frame's name, so it reads without its color. */
export const APPROVED_MARK = "✓ ";
/** Why an option was archived: another option of the piece was approved. */
export const REVIEW_ARCHIVED_OTHER_OPTION = "other_option";

export type BoardDeps = Pick<VideoReviewDeps, "db" | "artifacts" | "publicUrl"> & { live?: LiveDocs | null };

/** A canvas's address in the app. */
export function boardLink(publicUrl: string, orgId: string, fileId: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/org/${orgId}/drive/${fileId}`;
}

/** A version's frame name: the piece, its version, and the agent's note in short. */
export function frameName(title: string, version: number, note: string): string {
  const head = `${title} · v${version}`;
  const said = note.replace(/\s+/g, " ").trim();
  if (!said) return head.slice(0, 200);
  const room = 200 - head.length - 3;
  return room < 8 ? head.slice(0, 200) : `${head} — ${said.length > room ? `${said.slice(0, room - 1)}…` : said}`;
}

interface SlideSize {
  w: number;
  h: number;
}

/** Where a version's slides go inside its frame, and the frame's size: rows of `BOARD_ROW`, each slide `BOARD_SLIDE_W` wide. */
export function frameLayout(slides: readonly SlideSize[]): { w: number; h: number; boxes: TopBox[] } {
  const boxes: { x: number; y: number; w: number; h: number }[] = [];
  let y = PAD;
  let widest = 0;
  for (let start = 0; start < slides.length; start += BOARD_ROW) {
    const row = slides.slice(start, start + BOARD_ROW);
    let x = PAD;
    let tallest = 0;
    for (const s of row) {
      const h = s.w > 0 && s.h > 0 ? Math.round((BOARD_SLIDE_W * s.h) / s.w) : BOARD_SLIDE_W;
      boxes.push({ x, y, w: BOARD_SLIDE_W, h });
      x += BOARD_SLIDE_W + GAP;
      tallest = Math.max(tallest, h);
    }
    widest = Math.max(widest, x - GAP + PAD);
    y += tallest + GAP;
  }
  return { w: widest, h: y - GAP + PAD, boxes };
}

interface TopBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The shapes not inside a frame: what takes room on the canvas. */
function topBoxes(doc: Y.Doc): TopBox[] {
  return readShapes(doc, { text: false })
    .filter((s) => !s.parent && s.type !== "arrow")
    .map((s) => ({ x: s.x, y: s.y, w: s.w, h: s.h }));
}

/** The left edge of a new option's column: past everything on the canvas. */
export function nextColumnX(boxes: readonly TopBox[]): number {
  if (boxes.length === 0) return 0;
  return Math.max(...boxes.map((b) => b.x + b.w)) + OPTION_GAP;
}

/** The top of a new version's frame in a column: under whatever already sits across its width. */
export function nextRowY(boxes: readonly TopBox[], x: number, w: number): number {
  const across = boxes.filter((b) => b.x < x + w && b.x + b.w > x);
  if (across.length === 0) return 0;
  return Math.max(...across.map((b) => b.y + b.h)) + VERSION_GAP;
}

/**
 * Puts a version of a design piece on its canvas: the piece's own, the canvas of the review it is an option of
 * (`optionOf`, a new column), or a new one in the review's conversation. Returns the canvas's link; null when the
 * server has no live files or the version has no pictures. Errors are the caller's to swallow.
 */
export async function placeOnBoard(
  deps: BoardDeps,
  orgId: string,
  reviewId: string,
  opts: { optionOf?: string | null; runId?: string | null } = {},
): Promise<{ fileId: string; link: string } | null> {
  const live = deps.live;
  if (!live) return null;
  const [review] = await deps.db
    .select()
    .from(videoReviews)
    .where(and(eq(videoReviews.orgId, orgId), eq(videoReviews.id, reviewId)));
  if (review?.medium !== "design" || !review.agentId) return null;
  const [version] = await deps.db
    .select({ pages: videoReviewVersions.pages, note: videoReviewVersions.note })
    .from(videoReviewVersions)
    .where(and(eq(videoReviewVersions.reviewId, review.id), eq(videoReviewVersions.version, review.version)));
  const pages = version?.pages ?? [];
  if (pages.length === 0) return null;
  const actor: ArtifactActor = {
    type: "agent",
    agentId: review.agentId,
    channelId: review.channelId,
    threadId: review.threadId,
    runId: opts.runId ?? null,
  };

  let board: DesignBoardRef | null = review.board ?? null;
  let newColumn = false;
  if (!board && opts.optionOf) {
    const [first] = await deps.db
      .select({ board: videoReviews.board, agentId: videoReviews.agentId })
      .from(videoReviews)
      .where(and(eq(videoReviews.orgId, orgId), eq(videoReviews.id, opts.optionOf)));
    if (first?.board && first.agentId === review.agentId) {
      board = { fileId: first.board.fileId, x: 0, frames: {} };
      newColumn = true;
    }
  }
  if (!board) {
    const made = await createLiveFile(deps.artifacts, actor, orgId, {
      kind: "canvas",
      title: `${review.title} — quadro`.slice(0, 200),
      channelId: review.channelId,
      threadId: review.threadId,
      note: "Versões e opções da peça",
    });
    board = { fileId: made.id, x: 0, frames: {} };
  }

  // The slides' pictures, as the canvas's own assets.
  const slides: { asset: string; w: number; h: number }[] = [];
  for (const page of pages) {
    const stored = await reviewVersionFile(deps, orgId, page.artifactId);
    if (!stored || stored.size > SLIDE_BYTES) continue;
    const object = await stored.store.get(stored.blobKey);
    if (!object) continue;
    const asset = await putAsset(deps.artifacts, actor, orgId, board.fileId, {
      bytes: object.body,
      contentType: object.contentType ?? "image/png",
      source: "copied",
      runId: opts.runId ?? null,
    });
    slides.push({ asset: asset.id, w: asset.width ?? 1080, h: asset.height ?? 1350 });
  }
  if (slides.length === 0) return null;

  const layout = frameLayout(slides);
  const name = frameName(review.title, review.version, version?.note ?? "");
  const origin = { kind: "agent" as const, agentId: review.agentId, ...(opts.runId ? { runId: opts.runId } : {}) };
  const placed = board;
  const { result: frameId } = await live.edit(orgId, placed.fileId, origin, (doc) => {
    const boxes = topBoxes(doc);
    if (newColumn) placed.x = nextColumnX(boxes);
    const y = nextRowY(boxes, placed.x, layout.w);
    const frame = addShape(doc, { type: "frame", name, x: placed.x, y, w: layout.w, h: layout.h }, origin);
    slides.forEach((slide, i) => {
      const box = layout.boxes[i];
      if (!box) return;
      addShape(
        doc,
        {
          type: "image",
          asset: slide.asset,
          nw: slide.w,
          nh: slide.h,
          alt: `${review.title} · v${review.version} · ${i + 1}`,
          parent: frame,
          x: placed.x + box.x,
          y: y + box.y,
          w: box.w,
          h: box.h,
        },
        origin,
      );
    });
    return frame;
  });
  const next: DesignBoardRef = { ...placed, frames: { ...placed.frames, [String(review.version)]: frameId } };
  await deps.db.update(videoReviews).set({ board: next }).where(eq(videoReviews.id, review.id));
  return { fileId: placed.fileId, link: boardLink(deps.publicUrl, orgId, placed.fileId) };
}

/**
 * A decision on a design piece, on its canvas: the approved version's frame turns green and every other option of
 * the piece still open is archived (`other_option`), its frame grayed. Returns the options archived.
 */
export async function settleBoardOptions(
  deps: Pick<BoardDeps, "db" | "live">,
  userId: string,
  orgId: string,
  reviewId: string,
): Promise<string[]> {
  const [review] = await deps.db
    .select({
      id: videoReviews.id,
      board: videoReviews.board,
      version: videoReviews.version,
      agentId: videoReviews.agentId,
    })
    .from(videoReviews)
    .where(and(eq(videoReviews.orgId, orgId), eq(videoReviews.id, reviewId)));
  const board = review?.board;
  if (!review || !board) return [];
  const others = await deps.db
    .select({
      id: videoReviews.id,
      title: videoReviews.title,
      channelId: videoReviews.channelId,
      version: videoReviews.version,
      board: videoReviews.board,
    })
    .from(videoReviews)
    .where(
      and(
        eq(videoReviews.orgId, orgId),
        ne(videoReviews.id, review.id),
        eq(videoReviews.medium, "design"),
        inArray(videoReviews.status, ["in_review", "changes"]),
      ),
    );
  const siblings = others.filter((o) => o.board?.fileId === board.fileId);
  const archived: string[] = [];
  const now = new Date();
  for (const s of siblings) {
    await deps.db.transaction(async (tx) => {
      const done = await tx
        .update(videoReviews)
        .set({ status: "archived", archivedReason: REVIEW_ARCHIVED_OTHER_OPTION, updatedAt: now })
        .where(and(eq(videoReviews.id, s.id), inArray(videoReviews.status, ["in_review", "changes"])))
        .returning({ id: videoReviews.id });
      if (done.length === 0) return;
      archived.push(s.id);
      await recordAudit(tx, {
        orgId,
        actor: { type: "person", id: userId },
        action: "video_review.archived",
        target: { type: "video_review", id: s.id },
        channelId: s.channelId,
        details: { title: s.title, reason: REVIEW_ARCHIVED_OTHER_OPTION, version: s.version, chosen: review.id },
      });
    });
  }
  const live = deps.live;
  if (!live) return archived;
  const approvedFrame = board.frames[String(review.version)];
  const asideFrames = siblings
    .filter((s) => archived.includes(s.id))
    .map((s) => s.board?.frames[String(s.version)])
    .filter((id): id is string => Boolean(id));
  const origin = { kind: "system" as const };
  await live
    .edit(orgId, board.fileId, origin, (doc) => {
      const shapes = new Map(readShapes(doc, { text: false }).map((s) => [s.id, s]));
      const present = new Set(shapes.keys());
      const approved = approvedFrame ? shapes.get(approvedFrame) : undefined;
      if (approved) {
        const name = approved.name ?? "";
        updateShape(
          doc,
          approved.id,
          {
            fill: APPROVED_FILL,
            ...(name.startsWith(APPROVED_MARK) ? {} : { name: `${APPROVED_MARK}${name}`.slice(0, 200) }),
          },
          origin,
        );
      }
      for (const id of asideFrames) if (present.has(id)) updateShape(doc, id, { fill: SET_ASIDE_FILL }, origin);
    })
    .catch(() => {});
  return archived;
}
