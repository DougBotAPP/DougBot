import { afterEach, describe, expect, test } from "bun:test";
import type { CutPicture, PictureRect } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  blockSpecAt,
  createFileArtifact,
  drainOutbox,
  exportPanorama,
  getBlockState,
  postPersonMessage,
  setBlockState,
  slideFileName,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** A PNG's first bytes: enough for its size to be read (`imageSize`). */
function pngHeader(width: number, height: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 0);
  b.set(
    [..."IHDR"].map((c) => c.charCodeAt(0)),
    12,
  );
  const view = new DataView(b.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return b;
}

let shown: Record<string, unknown> = {};
function agent(req: ModelRequest) {
  const text = JSON.stringify(req.messages.at(-1)?.content);
  if (text.includes("tool_result")) return { chunks: ["Pronto."] };
  return { chunks: [], toolUses: [{ name: "show_block", input: { title: "Carrossel", spec: { parts: [shown] } } }] };
}

/** The owner's photo in #general, then the agent's block over it; the block's row, or null when it was refused. */
async function showWith(part: (fileId: string) => Record<string, unknown>, size = { width: 4000, height: 1000 }) {
  f = await setup({ blockTools: true, reply: agent });
  const photo = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title: "Praia",
    name: "Praia de Itacaré.png",
    channelId: f.general.id,
    bytes: pngHeader(size.width, size.height),
  });
  shown = part(photo.id);
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev mostra o carrossel",
  });
  await drainOutbox(f.db, f.handlers);
  const [block] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.kind, "block"));
  return { photo, block: block ?? null };
}

const panorama = (id: string) => ({ type: "panorama", name: "pano", artifactId: id, slides: 3, why: "Foto de 4:1" });

describe("creative-review blocks on the server", () => {
  test("a panorama's photo is checked and its proportions written into the block", async () => {
    const { block } = await showWith(panorama);
    if (!block) throw new Error("no block");
    const spec = await blockSpecAt(f.artifactDeps, f.org.id, block.id, 1);
    expect(spec?.parts[0]).toMatchObject({ type: "panorama", aspect: 4 });
  });

  test("a photo that isn't panoramic is refused: no carousel is invented", async () => {
    const { block } = await showWith(panorama, { width: 1200, height: 1000 });
    expect(block).toBeNull();
  });

  test("behind-the-scenes moments must come from a video of the conversation", async () => {
    const { block } = await showWith((id) => ({
      type: "outtakes",
      name: "b",
      items: [
        { id: "m1", artifactId: id, sourceInMs: 0, sourceOutMs: 2000, kind: "laugh", label: "x", heard: "risos" },
      ],
    }));
    expect(block).toBeNull();
  });

  test("the export cuts the slides where the person framed them, numbered in order, and offers them to everyone", async () => {
    const { block } = await showWith(panorama);
    if (!block) throw new Error("no block");
    await setBlockState(f.artifactDeps, f.owner.id, f.org.id, block.id, { version: 1, values: { pano: 1 } });
    let asked: { rects: readonly PictureRect[]; size: { width: number; height: number } } | null = null;
    const cut: CutPicture = async (_bytes, rects, size) => {
      asked = { rects, size };
      return rects.map((_, i) => new Uint8Array([0xff, 0xd8, i]));
    };
    const done = await exportPanorama(f.artifactDeps, cut, f.owner.id, f.org.id, block.id, {
      version: 1,
      name: "pano",
    });
    expect(done.files.map((x) => x.name)).toEqual([
      "praia-de-itacare-01-of-03.jpg",
      "praia-de-itacare-02-of-03.jpg",
      "praia-de-itacare-03-of-03.jpg",
    ]);
    if (!asked) throw new Error("not cut");
    const { rects, size } = asked as { rects: PictureRect[]; size: { width: number; height: number } };
    expect(size).toEqual({ width: 1080, height: 1350 });
    // Framed at the right end: the slides end at the photo's edge and join.
    expect((rects[2]?.x ?? 0) + (rects[2]?.w ?? 0)).toBe(4000);
    expect(rects[1]?.x).toBe((rects[0]?.x ?? 0) + (rects[0]?.w ?? 0));
    // In the block's conversation, and in its state for everyone.
    const files = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.kind, "file"));
    expect(files.filter((x) => x.channelId === f.general.id)).toHaveLength(4);
    const state = await getBlockState(f.artifactDeps, f.owner.id, f.org.id, block.id, 1);
    expect(state.state.pano_files).toEqual(done.files.map((x) => x.id));
  });

  test("a server with no ffmpeg says so", async () => {
    const { block } = await showWith(panorama);
    if (!block) throw new Error("no block");
    await expect(
      exportPanorama(f.artifactDeps, null, f.owner.id, f.org.id, block.id, { version: 1, name: "pano" }),
    ).rejects.toThrow(/ffmpeg/);
  });

  test("slide names sort in order", () => {
    expect(slideFileName("praia", 9, 10)).toBe("praia-10-of-10.jpg");
    expect(slideFileName("praia", 0, 10) < slideFileName("praia", 1, 10)).toBe(true);
  });
});
