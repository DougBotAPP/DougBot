import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { readShapes } from "@dougbot/live";
import {
  APPROVED_FILL,
  APPROVED_MARK,
  BOARD_SLIDE_W,
  createFileArtifact,
  decideVideoReview,
  frameLayout,
  frameName,
  type LiveDocs,
  nextColumnX,
  nextRowY,
  REVIEW_ARCHIVED_OTHER_OPTION,
  SET_ASIDE_FILL,
  sendDesignForReview,
  type VideoReviewDeps,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { liveDocsFor } from "./live-fixtures";

/** A design piece's canvas of versions and options (docs/adr/doug-0010-design-review.md, addendum 2026-12-09 part 3). */

let f: Fixture;
let live: LiveDocs;
beforeEach(async () => {
  f = await setup();
  live = liveDocsFor(f, "a");
});
afterEach(async () => {
  await live.stop();
  await f.close();
});

const deps = (withLive = true): VideoReviewDeps => ({
  db: f.db,
  pubsub: f.pubsub,
  artifacts: f.artifactDeps,
  engines: () => [],
  publicUrl: "https://doug.example/",
  ...(withLive ? { live } : {}),
});

/** A 4×5 PNG: a slide in the feed's 4:5. */
const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAFCAIAAADtz9qMAAAAEElEQVR4nGP438AARwxkcADg0B3tNVL+ogAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const picture = (name: string) =>
  createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title: name,
    name,
    bytes: PNG,
    contentType: "image/png",
    channelId: f.general.id,
  });

const ctx = () => ({
  orgId: f.org.id,
  agentId: f.agent.id,
  runId: crypto.randomUUID(),
  channelId: f.general.id,
  threadRootId: "",
  triggerMessageId: "",
});

async function shapesOf(fileId: string) {
  const { doc } = await live.read(f.org.id, fileId);
  try {
    return readShapes(doc, { text: false });
  } finally {
    doc.destroy();
  }
}

describe("a design piece's canvas", () => {
  test("a frame's slides sit in rows of ten at the slide width, its size around them", () => {
    const one = frameLayout([{ w: 1080, h: 1350 }]);
    expect(one.boxes).toEqual([{ x: 32, y: 32, w: BOARD_SLIDE_W, h: 338 }]);
    expect(one).toMatchObject({ w: 32 + BOARD_SLIDE_W + 32, h: 32 + 338 + 32 });
    const twelve = frameLayout(Array.from({ length: 12 }, () => ({ w: 1080, h: 1080 })));
    expect(twelve.boxes[10]).toEqual({ x: 32, y: 32 + 270 + 24, w: 270, h: 270 });
    expect(twelve.w).toBe(32 + 10 * 270 + 9 * 24 + 32);
  });

  test("a new option goes past everything; a new version under what sits across its column", () => {
    expect(nextColumnX([])).toBe(0);
    expect(nextColumnX([{ x: 0, y: 0, w: 400, h: 100 }])).toBe(560);
    const boxes = [
      { x: 0, y: 0, w: 400, h: 500 },
      { x: 600, y: 0, w: 400, h: 900 },
    ];
    expect(nextRowY(boxes, 0, 400)).toBe(596);
    expect(nextRowY(boxes, 600, 400)).toBe(996);
    expect(nextRowY(boxes, 2000, 400)).toBe(0);
  });

  test("a frame is named by the piece, its version and the note in short", () => {
    expect(frameName("Carrossel Aurora", 2, "")).toBe("Carrossel Aurora · v2");
    expect(frameName("Carrossel Aurora", 2, "título  menor\nfoto nova")).toBe(
      "Carrossel Aurora · v2 — título menor foto nova",
    );
    expect(frameName("P", 1, "x".repeat(400)).length).toBe(200);
  });

  test("every version lands on one canvas, the newest under the one before", async () => {
    const a = await picture("s1.png");
    const b = await picture("s2.png");
    const first = await sendDesignForReview(deps(), ctx(), { pages: [a.id, b.id], title: "Carrossel Aurora" });
    expect(first.board).toMatch(/^https:\/\/doug\.example\/org\/[0-9a-f-]+\/drive\/[0-9a-f-]+$/);
    const [row] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, first.review.id));
    const board = row?.board;
    expect(board?.frames["1"]).toBeString();
    const [canvas] = await f.db
      .select()
      .from(schema.artifacts)
      .where(eq(schema.artifacts.id, board?.fileId ?? ""));
    expect(canvas).toMatchObject({ kind: "canvas", channelId: f.general.id, title: "Carrossel Aurora — quadro" });

    const c = await picture("s1-v2.png");
    const second = await sendDesignForReview(deps(), ctx(), {
      pages: [c.id],
      reviewId: first.review.id,
      note: "título menor",
    });
    expect(second.board).toBe(first.board);
    const shapes = await shapesOf(board?.fileId ?? "");
    const frames = shapes.filter((s) => s.type === "frame").sort((x, y) => x.y - y.y);
    expect(frames.map((s) => s.name)).toEqual(["Carrossel Aurora · v1", "Carrossel Aurora · v2 — título menor"]);
    expect(frames[1]?.x).toBe(frames[0]?.x ?? -1);
    expect(frames[1]?.y).toBeGreaterThan((frames[0]?.y ?? 0) + (frames[0]?.h ?? 0));
    const images = shapes.filter((s) => s.type === "image");
    expect(images).toHaveLength(3);
    expect(images.filter((s) => s.parent === frames[0]?.id)).toHaveLength(2);
    expect(images.every((s) => s.asset && s.w === BOARD_SLIDE_W && s.h === 338)).toBe(true);
  });

  test("an option sits in a column beside the first; approving it sets the other aside", async () => {
    const a = await picture("a.png");
    const first = await sendDesignForReview(deps(), ctx(), { pages: [a.id], title: "Capa" });
    const b = await picture("b.png");
    const option = await sendDesignForReview(deps(), ctx(), {
      pages: [b.id],
      title: "Capa (escura)",
      optionOf: first.review.id,
    });
    expect(option.board).toBe(first.board);
    const [one] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, first.review.id));
    const [two] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, option.review.id));
    const fileId = one?.board?.fileId ?? "";
    const before = await shapesOf(fileId);
    const frameOf = (id: string | undefined) => before.find((s) => s.id === id);
    const left = frameOf(one?.board?.frames["1"]);
    const right = frameOf(two?.board?.frames["1"]);
    expect(right?.x).toBeGreaterThan((left?.x ?? 0) + (left?.w ?? 0));
    expect(right?.y).toBe(0);

    await decideVideoReview(deps(), f.owner.id, f.org.id, option.review.id, { decision: "approve" });
    const [setAside] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, first.review.id));
    expect(setAside).toMatchObject({ status: "archived", archivedReason: REVIEW_ARCHIVED_OTHER_OPTION });
    const after = await shapesOf(fileId);
    expect(after.find((s) => s.id === right?.id)).toMatchObject({
      fill: APPROVED_FILL,
      name: `${APPROVED_MARK}Capa (escura) · v1`,
    });
    expect(after.find((s) => s.id === left?.id)?.name).toBe("Capa · v1");
    expect(after.find((s) => s.id === left?.id)?.fill).toBe(SET_ASIDE_FILL);
    const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "video_review.archived"));
    expect(audit.map((r) => r.targetId)).toContain(first.review.id);
  });

  test("option_of is another of the agent's own design reviews, never beside review_id", async () => {
    const a = await picture("a.png");
    const first = await sendDesignForReview(deps(), ctx(), { pages: [a.id], title: "Capa" });
    await expect(
      sendDesignForReview(deps(), ctx(), { pages: [a.id], reviewId: first.review.id, optionOf: first.review.id }),
    ).rejects.toMatchObject({ code: "video_review.option_of" });
    await expect(
      sendDesignForReview(deps(), ctx(), { pages: [a.id], optionOf: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: "video_review.option_of" });
  });

  test("without live files a piece is sent as before, with no canvas", async () => {
    const a = await picture("a.png");
    const sent = await sendDesignForReview(deps(false), ctx(), { pages: [a.id], title: "Capa" });
    expect(sent.board).toBeNull();
    const [row] = await f.db.select().from(schema.videoReviews).where(eq(schema.videoReviews.id, sent.review.id));
    expect(row?.board).toBeNull();
  });
});
