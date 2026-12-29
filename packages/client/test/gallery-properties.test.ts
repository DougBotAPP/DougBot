import { expect, test } from "bun:test";
import { GEN_SCENE_MIN, genSceneScale } from "@dougbot/ui/gen-reveal";
import { array, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import { recallItems } from "../src/lib/attach-recall";
import { aspectRatio, generationCaption, generationSlide } from "../src/lib/generation-look";
import { pendingGenerationsOf } from "../src/media/queries";

test("164947e443: malformed messages and generation entries never displace valid neighbors", () => {
  const bad = pick([
    null,
    undefined,
    0,
    false,
    [],
    {},
    { id: "bad", kind: "audio" },
    { kind: "video" },
    { id: "", kind: "image" },
  ]);
  forAll(array(bad), (junk) => {
    const messages = [
      { id: "a", body: "first", createdAt: "1" },
      { id: "b", body: "last", createdAt: "2" },
    ];
    const malformed = junk.map((body, i) => ({ id: String(i), body: body as never, createdAt: "3" }));
    expect(recallItems({ messages: [...malformed, ...messages] })).toEqual(recallItems({ messages }));
    const a = { id: "a", kind: "image", aspect: "9:16" } as const;
    const b = { id: "b", kind: "video" } as const;
    expect(pendingGenerationsOf({ generations: [...junk, a, ...junk, b, { ...a, kind: "video" }] })).toEqual([a, b]);
  });
});

test("04cb26c29a: the scene scales down with either dimension and invalid aspect ratios stay finite", () => {
  forAll(record({ width: int(1, 4000), height: int(1, 4000) }), ({ width, height }) => {
    const ratio = aspectRatio(`${width}:${height}`);
    expect(ratio).toBe(width / height);
    const scale = genSceneScale(width, height);
    expect(scale).toBe(genSceneScale(height, width));
    expect(scale).toBeGreaterThanOrEqual(GEN_SCENE_MIN);
    expect(scale).toBeLessThanOrEqual(1);
    expect(genSceneScale(width / 2, height / 2)).toBeLessThanOrEqual(scale);
  });
  for (const bad of ["0:0", "1:0", "auto", `${"9".repeat(400)}:1`, `1:${"9".repeat(400)}`])
    expect(aspectRatio(bad)).toBe(1);
});

test("61c7a0c6eb gallery captions keep the media kind in every state and actions require a completed file", () => {
  const t = ((key: string) => key) as Parameters<typeof generationCaption>[0];
  const createdAt = "2026-12-01T10:00:00Z";
  const item = record({
    kind: pick(["image", "video"] as const),
    status: pick(["running", "failed", "succeeded"] as const),
    credits: int(0, 100),
    artifactId: pick([null, "file"]),
  });
  forAll(array(item, { min: 1, max: 10 }), (views) => {
    const slides = views.map((v, i) => {
      const g = { id: String(i), kind: v.kind, aspect: "16:9" };
      const view = {
        ...v,
        id: g.id,
        model: "test",
        prompt: "",
        options: { quality: "high" },
        error: null,
        userId: null,
        agentId: null,
        createdAt,
        finishedAt: null,
      };
      expect(generationSlide(g, undefined, createdAt).state).toBe("loading");
      return generationSlide(g, view, createdAt);
    });
    for (const [i, slide] of slides.entries()) {
      const v = views[i];
      if (!v || !slide.facts) throw Error("missing generation");
      expect(slide.facts.aspect).toBe("16:9");
      for (const narrow of [false, true]) {
        const caption = generationCaption(t, slides, slide, slide.facts, narrow);
        const noun = slide.kind === "video" ? "video" : "image";
        expect(caption.line.split(" · ")[0]).toBe(
          slides.length === 1 ? `mediaGen.${noun}` : slide.kind === "video" ? "mediaGen.nVideos" : "mediaGen.nImages",
        );
        expect(caption.credits).toBe(views.reduce((sum, g) => sum + g.credits, 0));
        expect(caption.ready).toBe(v.status === "succeeded" && !!v.artifactId);
        expect(caption.line.includes("high")).toBe(!narrow);
      }
    }
  });
});
