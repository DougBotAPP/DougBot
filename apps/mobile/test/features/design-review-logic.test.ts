import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { VideoReviewNote } from "@dougbot/client";
import { designNotes, designZipUrl } from "@dougbot/client/lib/design-review";
import {
  canDownloadDesignSlide,
  canDownloadDesignZip,
  clampStep,
  DESIGN_HERO_WIDTH,
  DESIGN_THUMB_WIDTH,
  designCoverUrl,
  designDownloadFileName,
  designPrefetchTargets,
  designSlideState,
  designZipFileName,
  editable,
  replaceFileExtension,
  reviewThumbnailKind,
  sniffImageFormat,
  sourceUrlOf,
  videoDownloadFileName,
} from "../../src/features/review/design-logic";

const note = (over: Partial<VideoReviewNote>): VideoReviewNote => ({
  id: "n",
  version: 1,
  atMs: null,
  endMs: null,
  page: null,
  kind: null,
  x: null,
  y: null,
  body: "",
  attachments: [],
  voice: false,
  author: null,
  sent: false,
  createdAt: "",
  ...over,
});

describe("design review on the phone", () => {
  const notes = [
    note({ id: "w", page: null }),
    note({ id: "b", page: 2, x: 0.5, y: 0.5 }),
    note({ id: "a", page: 1, x: 0.1, y: 0.2 }),
    note({ id: "c", page: 2, sent: true }),
    note({ id: "old", version: 2, page: 1 }),
  ];

  test("notes go by slide, the whole piece last, and pins are numbered in that order", () => {
    const { notes: shown, numbers } = designNotes(notes, 1, "last");
    expect(shown.map((n) => n.id)).toEqual(["a", "b", "c", "w"]);
    expect([...numbers]).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
  });

  test("a slide's pins need a point; its count is what was not sent", () => {
    const { pins, pending } = designNotes(notes, 1, "last");
    expect(pins.get(2)?.map((n) => n.id)).toEqual(["b"]);
    expect(pending.get(2)).toBe(1);
  });

  test("only the newest version in review or approved, with its page, opens in the editor", () => {
    const v = (version: number, source: boolean) => ({
      version,
      artifactId: "x",
      note: "",
      light: false,
      pages: [],
      source,
      editedBy: null,
      createdAt: "",
    });
    const review = { versions: [v(1, true), v(2, true)], status: "in_review" as const, version: 2 };
    expect(editable(review, 2)).toBe(true);
    expect(editable(review, 1)).toBe(false);
    expect(editable({ ...review, status: "approved" }, 2)).toBe(true);
    expect(editable({ ...review, status: "changes" }, 2)).toBe(false);
    expect(editable({ ...review, versions: [v(1, true), v(2, false)] }, 2)).toBe(false);
  });

  test("the page's address comes from a slide's, and steppers stay in range", () => {
    expect(sourceUrlOf("https://x/api/app/organizations/o/video-reviews/r/versions/3/pages/12")).toBe(
      "https://x/api/app/organizations/o/video-reviews/r/versions/3/source",
    );
    expect(sourceUrlOf("https://x/api/app/organizations/o/video-reviews/r/versions/3/pages/12?w=1200")).toBe(
      "https://x/api/app/organizations/o/video-reviews/r/versions/3/source",
    );
    expect(clampStep(98, 5, 0, 100)).toBe(100);
    expect(clampStep(3, -5, 0, 100)).toBe(0);
  });

  test("thumbnail kind shows design covers with no play button, and videos with play", () => {
    expect(reviewThumbnailKind({ medium: "design", cover: "slide-1" })).toEqual({
      kind: "design-image",
      showPlay: false,
    });
    expect(reviewThumbnailKind({ medium: "design", cover: null })).toEqual({
      kind: "design-empty",
      showPlay: false,
    });
    expect(reviewThumbnailKind({ medium: "video", cover: null })).toEqual({
      kind: "video",
      showPlay: true,
    });

    const pageUrl = (orgId: string, reviewId: string, version: number, page: number, options?: { w?: number }) =>
      `/org/${orgId}/reviews/${reviewId}/v${version}/p${page}${options?.w ? `?w=${options.w}` : ""}`;
    expect(
      designCoverUrl(
        pageUrl,
        "org1",
        { id: "r1", medium: "design", cover: "a1", version: 2, coverVersion: 1 },
        DESIGN_HERO_WIDTH,
      ),
    ).toBe(`/org/org1/reviews/r1/v1/p1?w=${DESIGN_HERO_WIDTH}`);
    expect(
      designCoverUrl(
        pageUrl,
        "org1",
        { id: "r1", medium: "design", cover: "a1", version: 2, coverVersion: null },
        DESIGN_THUMB_WIDTH,
      ),
    ).toBe(`/org/org1/reviews/r1/v2/p1?w=${DESIGN_THUMB_WIDTH}`);
    expect(
      designCoverUrl(pageUrl, "org1", { id: "r2", medium: "video", cover: null, version: 1 }, DESIGN_THUMB_WIDTH),
    ).toBe("");
  });

  test("slide state distinguishes removed/404, loading, and ready", () => {
    expect(designSlideState({ removed: true, failed: false, loaded: false })).toBe("removed");
    expect(designSlideState({ removed: false, failed: true, loaded: false })).toBe("removed");
    expect(designSlideState({ removed: false, failed: false, loaded: false })).toBe("loading");
    expect(designSlideState({ removed: false, failed: false, loaded: true })).toBe("ready");
  });

  test("prefetch targets pick the next slide and neighboring versions while skipping missing pages", () => {
    const v = (version: number, pages: string[], missingPages: number[] = []) => ({
      version,
      artifactId: pages[0] ?? "x",
      note: "",
      light: false,
      pages,
      missingPages,
      source: false,
      editedBy: null,
      createdAt: "",
    });
    const review = {
      versions: [v(1, ["a1", "a2"]), v(2, ["b1", "b2", "b3"], [2]), v(3, ["c1"], [1])],
    };
    // On v1 slide 1: next slide is v1p2, neighboring v2 slide 1 is live, v3 slide 1 is missing so skipped.
    expect(designPrefetchTargets(review, 1, 1)).toEqual([
      { version: 1, page: 2 },
      { version: 2, page: 1 },
    ]);
    // On v2 slide 1: v2p2 is missing so skipped; v1p1 is live; v3p1 is missing.
    expect(designPrefetchTargets(review, 2, 1)).toEqual([{ version: 1, page: 1 }]);
  });

  test("download availability distinguishes missing slides, single-slide, and multi-slide zips", () => {
    expect(canDownloadDesignSlide(undefined, 1)).toBe(false);
    expect(canDownloadDesignSlide({ pages: ["a1", "a2"], missingPages: [2] }, 1)).toBe(true);
    expect(canDownloadDesignSlide({ pages: ["a1", "a2"], missingPages: [2] }, 2)).toBe(false);
    expect(canDownloadDesignSlide({ pages: ["a1"], missingPages: [] }, 2)).toBe(false);

    expect(canDownloadDesignZip(undefined)).toBe(false);
    expect(canDownloadDesignZip({ pages: ["a1"], missingPages: [] })).toBe(false);
    expect(canDownloadDesignZip({ pages: ["a1", "a2"], missingPages: [2] })).toBe(true);
    expect(canDownloadDesignZip({ pages: ["a1", "a2"], missingPages: [1, 2] })).toBe(false);
  });

  test("download file names handle single slides, carousels, zips, videos, and unsafe characters", () => {
    expect(designDownloadFileName("Banner Natal", 2, 1, 1)).toBe("Banner Natal V2.png");
    expect(designDownloadFileName("Banner Natal", 2, 3, 5)).toBe("Banner Natal V2 3.png");
    expect(designDownloadFileName("Capa: 10/12?", 1, 2, 3, "jpg")).toBe("Capa- 10-12- V1 2.jpg");
    expect(designDownloadFileName("...", 1, 1, 1)).toBe("V1.png");
    expect(designDownloadFileName("...", 1, 2, 3)).toBe("V1 2.png");

    expect(designZipFileName("Carrossel: A/B", 3)).toBe("Carrossel- A-B V3.zip");
    expect(videoDownloadFileName("Reels / Corte", 4)).toBe("Reels - Corte V4.mp4");
  });

  test("designZipUrl uses pagesZipUrl when present, derives from pageUrl fallback, and returns empty when unavailable", () => {
    expect(
      designZipUrl(
        (orgId, reviewId, version, options) =>
          `https://api.example/org/${orgId}/reviews/${reviewId}/v${version}/pages.zip?name=${encodeURIComponent(options?.name ?? "")}`,
        undefined,
        "o1",
        "r1",
        2,
        "Post",
      ),
    ).toBe("https://api.example/org/o1/reviews/r1/v2/pages.zip?name=Post%20V2");

    expect(
      designZipUrl(
        undefined,
        (orgId, reviewId, version, page) =>
          `https://api.example/org/${orgId}/video-reviews/${reviewId}/versions/${version}/pages/${page}`,
        "o1",
        "r1",
        2,
        "Post",
      ),
    ).toBe("https://api.example/org/o1/video-reviews/r1/versions/2/pages.zip?name=Post%20V2");

    expect(
      designZipUrl(
        undefined,
        (orgId, reviewId, version, page) =>
          `https://api.example/org/${orgId}/video-reviews/${reviewId}/versions/${version}/pages/${page}?token=abc`,
        "o1",
        "r1",
        1,
        "Post V",
      ),
    ).toBe("https://api.example/org/o1/video-reviews/r1/versions/1/pages.zip?token=abc&name=Post%20V%20V1");

    expect(designZipUrl(undefined, undefined, "o1", "r1", 1, "Post")).toBe("");
    expect(designZipUrl(undefined, () => "", "o1", "r1", 1, "Post")).toBe("");
  });

  test("sniffImageFormat detects JPEG, WebP, PNG, and defaults unknown bytes to PNG", () => {
    expect(sniffImageFormat(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toEqual({
      ext: "jpg",
      mime: "image/jpeg",
    });
    expect(sniffImageFormat(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toEqual({
      ext: "webp",
      mime: "image/webp",
    });
    expect(sniffImageFormat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toEqual({
      ext: "png",
      mime: "image/png",
    });
    expect(sniffImageFormat(new Uint8Array([1, 2, 3]))).toEqual({
      ext: "png",
      mime: "image/png",
    });

    expect(replaceFileExtension("Arte V1.png", "jpg")).toBe("Arte V1.jpg");
    expect(replaceFileExtension("Arte.final.png", "webp")).toBe("Arte.final.webp");
    expect(replaceFileExtension("SemExtensao", "png")).toBe("SemExtensao.png");
  });

  test("DesignReview and ReviewScreen wire direct downloads and Decided dock actions without boxShadow", () => {
    const read = (rel: string) => readFileSync(join(import.meta.dir, "../../src/features/review", rel), "utf8");
    const designReview = read("DesignReview.tsx");
    const reviewScreen = read("ReviewScreen.tsx");
    const decision = read("Decision.tsx");

    for (const code of [designReview, reviewScreen]) {
      expect(code).toContain("useReviewDownload");
      expect(code).toContain("actions={headerActions}");
      expect(code).toContain("<Decided review={review} version={version} actions={dockActions} />");
    }
    expect(designReview.match(/boxShadow/g) ?? []).toHaveLength(1); // Only the existing map pin shadow.
    expect(reviewScreen).not.toContain("boxShadow");

    const decidedFn = decision.slice(
      decision.indexOf("export function Decided("),
      decision.indexOf("export function Decision("),
    );
    expect(decidedFn).not.toContain("boxShadow");
  });
});
