import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { eq, schema } from "@dougbot/db";
import { BLOCK_LIMITS, compileBlock, parseBlockSpec, VIDEO_TEMPLATE_PREVIEW, viewBlock } from "@dougbot/ui/blocks/spec";
import { getArtifact } from "../src/artifacts";
import { isCore } from "../src/tools/directory";
import type { ToolContext, ToolDefinition } from "../src/tools/types";
import {
  CAMERA_SCALE_CEILING,
  createVideoTemplateToolSource,
  listVideoTemplates,
  PRESENT_VIDEO_TEMPLATES_TOOL,
  SCENE_LETTERING_SCALE_CEILING,
  VIDEO_TEMPLATES,
  videoTemplatesSpec,
} from "../src/video-templates";
import { type Fixture, setup } from "./fixtures";

const PUBLIC = join(import.meta.dir, "..", "..", "..", "apps", "web", "public");

const IDS = [
  "edit-falando-premium",
  "lettering-gigante",
  "corte-live-viral",
  "edicao-3d-cinema",
  "tela-dividida-motion",
  "motion-kinetic-type",
  "editorial-papel",
  "promo-lancamento",
  "depoimento-historia",
  "documentario-vlog",
  "explicativa-3d",
  "tour-de-imovel",
  "cena-criada-ia",
];

describe("the editing styles", () => {
  test("are the house's styles, each with both languages, an 8 s preview and its skill", () => {
    expect(VIDEO_TEMPLATES.map((t) => t.id)).toEqual(IDS);
    const skills = VIDEO_TEMPLATES.map((t) => t.skillSlug);
    expect(new Set(skills).size).toBe(IDS.length);
    for (const t of VIDEO_TEMPLATES) {
      for (const lang of [t.pt, t.en]) {
        expect(lang.name.length).toBeGreaterThan(0);
        expect(lang.summary.length).toBeGreaterThan(0);
        expect(lang.bestFor.length).toBeGreaterThan(0);
        // What a person reads has no semicolon and no em dash.
        expect(`${lang.name} ${lang.summary} ${lang.bestFor}`).not.toMatch(/[;—]/);
      }
      expect(t.durationPreviewSec).toBe(8);
      expect(["9:16", "16:9"]).toContain(t.aspect);
      expect(t.previewUrl).toBe(`/video-templates/${t.id}.webp`);
      expect(VIDEO_TEMPLATE_PREVIEW.test(t.previewUrl)).toBe(true);
      expect(t.tags).toHaveLength(4);
      expect(t.defaults.fps).toBeGreaterThan(0);
      expect(t.defaults.resolution).toBe(t.aspect === "9:16" ? "1080x1920" : "1920x1080");
      expect(t.defaults.targetLufs).toBe(-14);
      expect(t.defaults.truePeakDbtp).toBeLessThan(0);
    }
    expect(VIDEO_TEMPLATES.find((t) => t.id === "edit-falando-premium")?.skillSlug).toBe("edit-falando");
    expect(VIDEO_TEMPLATES.find((t) => t.id === "motion-kinetic-type")?.aspect).toBe("16:9");
  });

  test("each style's camera has bounds: no zoom by default on a person, never two scales alternating", () => {
    const policy = (id: string) => VIDEO_TEMPLATES.find((t) => t.id === id)?.cameraPolicy;
    expect(CAMERA_SCALE_CEILING).toBe(1.3);
    // The one style whose letterings live in the shot travels between the open frame and the face, as its reference does.
    expect(policy("lettering-gigante")).toMatchObject({
      zoomByDefault: true,
      allowAlternatingZoom: true,
      maxPunchesPerMin: 28,
      minPunchSpacingMs: 1200,
      maxScale: SCENE_LETTERING_SCALE_CEILING,
    });
    for (const t of VIDEO_TEMPLATES.filter((x) => x.id !== "lettering-gigante")) {
      const c = t.cameraPolicy;
      expect({ id: t.id, alternating: c.allowAlternatingZoom }).toEqual({ id: t.id, alternating: false });
      expect(c.maxScale).toBeGreaterThanOrEqual(1);
      expect(c.maxScale).toBeLessThanOrEqual(CAMERA_SCALE_CEILING);
      expect(c.minInsertMs).toBeGreaterThanOrEqual(800);
      expect(c.minFaceReturnMs).toBeGreaterThanOrEqual(1000);
      expect(c.deduplicateBroll).toBe(true);
      expect(c.minPunchSpacingMs).toBeGreaterThanOrEqual(2500);
      expect(Number.isInteger(c.maxPunchesPerMin) && c.maxPunchesPerMin >= 0).toBe(true);
      // The count a minute holds fits the spacing between two of them.
      expect(c.maxPunchesPerMin * c.minPunchSpacingMs).toBeLessThanOrEqual(60_000);
      if (!c.zoomByDefault) {
        expect(c.maxPunchesPerMin).toBeLessThanOrEqual(2);
        expect(c.minPunchSpacingMs).toBeGreaterThanOrEqual(4000);
      }
    }
    // Only kinetic type, with nobody on screen, and the letterings in the scene zoom by themselves.
    expect(VIDEO_TEMPLATES.filter((t) => t.cameraPolicy.zoomByDefault).map((t) => t.id)).toEqual([
      "lettering-gigante",
      "motion-kinetic-type",
    ]);
    // Someone talking to the camera stays at 1.16 or less.
    for (const id of ["edit-falando-premium", "corte-live-viral", "edicao-3d-cinema"])
      expect(policy(id)?.maxScale).toBeLessThanOrEqual(1.16);
    // A testimonial, paper and a split screen never punch.
    for (const id of ["tela-dividida-motion", "editorial-papel", "depoimento-historia"])
      expect(policy(id)?.maxPunchesPerMin).toBe(0);
  });

  test("what a person reads promises no zoom where the camera holds still", () => {
    for (const t of VIDEO_TEMPLATES) {
      if (t.cameraPolicy.zoomByDefault) continue;
      for (const text of [t.pt.name, t.pt.summary, t.en.name, t.en.summary, ...t.tags])
        expect({ id: t.id, text, zoom: /zoom/i.test(text) }).toEqual({ id: t.id, text, zoom: false });
    }
  });

  test("each preview is an animated WebP in the web app's public folder", () => {
    for (const t of VIDEO_TEMPLATES) {
      const path = join(PUBLIC, t.previewUrl);
      const size = statSync(path).size;
      expect(size).toBeGreaterThan(10_000);
      expect(size).toBeLessThan(1_000_000);
      const bytes = readFileSync(path);
      expect(bytes.subarray(0, 4).toString("latin1")).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString("latin1")).toBe("WEBP");
      // Animated: an ANIM chunk and more than thirty ANMF frame chunks in the file.
      expect(bytes.includes(Buffer.from("ANIM", "latin1"))).toBe(true);
      let frames = 0;
      let ms = 0;
      for (let i = bytes.indexOf("ANMF", 0, "latin1"); i >= 0; i = bytes.indexOf("ANMF", i + 4, "latin1")) {
        frames++;
        // A frame's own time: three bytes after its place and size (12 bytes past the chunk's header).
        ms += bytes.readUIntLE(i + 8 + 12, 3);
      }
      expect(frames).toBeGreaterThan(60);
      // As long as the catalog says it is.
      expect(Math.round(ms / 1000)).toBe(t.durationPreviewSec);
    }
  });

  test("list in Portuguese by default and in English when asked", () => {
    const pt = listVideoTemplates();
    expect(pt).toHaveLength(IDS.length);
    expect(pt[0]).toMatchObject({ id: "edit-falando-premium", name: "Edit Falando Premium", aspect: "9:16" });
    expect(listVideoTemplates("en-US")[0]?.name).toBe("Premium Talking Head");
    expect(listVideoTemplates("pt-BR")[1]?.name).toBe("Lettering Gigante");
  });

  test("make a block the apps draw, and refuse a style that isn't one", () => {
    const spec = videoTemplatesSpec({
      templateIds: ["promo-lancamento", "edit-falando-premium"],
      recommended: "edit-falando-premium",
      locale: "en",
    });
    const parsed = parseBlockSpec(spec);
    const part = viewBlock(compileBlock(parsed), {}, { locale: "pt-BR", thousand: "mil" }).parts[0];
    if (part?.kind !== "video_templates") throw new Error("not a card of styles");
    expect(part.items.map((x) => x.id)).toEqual(["edit-falando-premium", "promo-lancamento"]);
    expect(part.items[0]?.name).toBe("Premium Talking Head");
    expect(part.prompt).toBe("Which kind of edit fits your video? I can choose for you.");
    expect(() => videoTemplatesSpec({ templateIds: ["nope"] })).toThrow(/unknown template_ids/);
    expect(() => videoTemplatesSpec({ templateIds: ["corte-live-viral"], recommended: "promo-lancamento" })).toThrow(
      /recommended/,
    );
    expect(videoTemplatesSpec({}).parts[0]).toMatchObject({ type: "video_templates" });
  });
});

test("the whole catalog comes as one card per shape, the recommended one's first, each within what a phone takes", () => {
  const spec = parseBlockSpec(videoTemplatesSpec({ recommended: "documentario-vlog" }));
  const view = viewBlock(compileBlock(spec), {}, { locale: "pt-BR", thousand: "mil" });
  const cards = view.parts.flatMap((p) => (p.kind === "video_templates" ? [p] : []));
  expect(cards.map((c) => [c.label, c.allowChoose, c.allowReference])).toEqual([
    ["Horizontal", true, true],
    ["Vertical", false, false],
  ]);
  expect(cards[0]?.items[0]).toMatchObject({ id: "documentario-vlog", recommended: true });
  for (const c of cards) {
    expect(new Set(c.items.map((x) => x.aspect)).size).toBe(1);
    expect(c.items.length).toBeLessThanOrEqual(BLOCK_LIMITS.videoTemplates);
  }
  expect(cards.flatMap((c) => c.items.map((x) => x.id)).sort()).toEqual([...IDS].sort());
});

describe(PRESENT_VIDEO_TEMPLATES_TOOL, () => {
  let f: Fixture;
  afterEach(async () => {
    const current = f;
    f = undefined as unknown as Fixture;
    await current?.close();
  });

  const ctxOf = () =>
    ({ db: f.db, orgId: f.org.id, agentId: f.agent.id, channelId: f.general.id }) as unknown as ToolContext;
  /** The block's spec as the apps read it. */
  const specOf = async (id: string) => {
    const a = await getArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, id);
    if (a.content.kind !== "block") throw new Error("not a block");
    return parseBlockSpec(a.content.spec);
  };

  test("puts the styles under the agent's reply as a live block", async () => {
    f = await setup();
    const ctx = ctxOf();
    const tools = await createVideoTemplateToolSource(f.artifactDeps).tools(ctx);
    const present = tools.find((t) => t.name === PRESENT_VIDEO_TEMPLATES_TOOL);
    expect(present?.scope).toBe("");
    const out = await present?.execute(
      {
        template_ids: ["edit-falando-premium", "corte-live-viral", "promo-lancamento"],
        recommended: "corte-live-viral",
        prompt: "Qual estilo combina com o seu vídeo?",
      },
      ctx,
    );
    expect(out?.isError).toBeUndefined();
    const link = out?.data?.artifact as { id: string; version: number; title: string };
    expect(link.title).toBe("Estilos de edição");
    const [row] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, link.id));
    expect(row?.kind).toBe("block");
    expect(row?.inDrive).toBe(false);
    expect(row?.orgId).toBe(f.org.id);
    const part = (await specOf(link.id)).parts[0];
    expect(part).toMatchObject({
      type: "video_templates",
      prompt: "Qual estilo combina com o seu vídeo?",
      recommended: "corte-live-viral",
    });
    if (part?.type !== "video_templates") throw new Error("not a card of styles");
    expect(part.items.map((x) => x.previewUrl)).toEqual([
      "/video-templates/edit-falando-premium.webp",
      "/video-templates/corte-live-viral.webp",
      "/video-templates/promo-lancamento.webp",
    ]);
  });

  test("says what went wrong for an unknown style, and offers nothing without the Drive", async () => {
    f = await setup();
    const ctx = ctxOf();
    const [present] = await createVideoTemplateToolSource(f.artifactDeps).tools(ctx);
    const out = await present?.execute({ template_ids: ["nope"] }, ctx);
    expect(out?.isError).toBe(true);
    expect(out?.content).toContain("unknown template_ids");
    expect(await f.db.select().from(schema.artifacts)).toHaveLength(0);
    expect(await createVideoTemplateToolSource(null).tools(ctx)).toEqual([]);
  });

  test("is in the house editor's hands from the first round, and one search away for anyone else", async () => {
    f = await setup();
    const ctx = ctxOf();
    const source = createVideoTemplateToolSource(f.artifactDeps);
    const [other] = await source.tools(ctx);
    expect(other?.upFront).toBeUndefined();
    expect(isCore(other as ToolDefinition)).toBe(false);
    await f.db.update(schema.agents).set({ houseTemplate: "sony" }).where(eq(schema.agents.id, f.agent.id));
    const [sony] = await source.tools(ctx);
    expect(sony?.upFront).toBe(true);
    expect(isCore(sony as ToolDefinition)).toBe(true);
    // The same words for both: only where it is listed changes.
    expect(sony?.description).toBe(other?.description as string);
  });

  test("speaks English when asked", async () => {
    f = await setup();
    const ctx = ctxOf();
    const [present] = await createVideoTemplateToolSource(f.artifactDeps).tools(ctx);
    const out = await present?.execute({ locale: "en", allow_reference: false }, ctx);
    const link = out?.data?.artifact as { id: string; title: string };
    expect(link.title).toBe("Editing styles");
    const { parts } = await specOf(link.id);
    const part = parts[0];
    if (part?.type !== "video_templates") throw new Error("not a card of styles");
    expect(parts.flatMap((p) => (p.type === "video_templates" ? p.items : []))).toHaveLength(IDS.length);
    expect(part.allowReference).toBe(false);
    expect(part.items[0]?.name).toBe("Premium Talking Head");
  });
});
