import { describe, expect, test } from "bun:test";
import { modelBrand } from "../src/media/brand";
import {
  fitMediaFiles,
  isKnownMediaMode,
  type MediaFileSet,
  mediaMissing,
  mediaModeFor,
  mediaModeSpec,
  mediaModes,
  mediaModeWords,
  mediaNamesMode,
  mediaServiceMode,
  NO_MEDIA_FILES,
  pickMediaMode,
} from "../src/media/inputs";
import { type MediaModeEntry, type MediaModel, mediaPrice } from "../src/media/types";

// A catalog v2 (docs/adr/doug-0168-media-catalog-in-the-cloud.md): the ways in, the maker and what reference pictures
// add come from the cloud, so a mode or a price rule added there shows here without an update.

const entry = (over: Partial<MediaModeEntry> & Pick<MediaModeEntry, "id" | "service">): MediaModeEntry => ({
  firstFrame: false,
  lastFrame: false,
  video: false,
  images: 0,
  videos: 0,
  audios: 0,
  ...over,
});

const TEXT = entry({ id: "text", service: "text_to_video" });
const FIRST = entry({ id: "first", service: "first_n_last_frames", firstFrame: true, near: ["references"] });
/** A mode the apps have never heard of: a face swapped from one picture onto a clip. */
const SWAP = entry({
  id: "face_swap",
  service: "face_swap",
  label: { pt: "Trocar rosto", en: "Swap a face" },
  hint: { pt: "Um vídeo e a foto do rosto.", en: "A clip and the face's photo." },
  video: true,
  images: 1,
  near: ["first", "text"],
});

const clipper: MediaModel = {
  id: "clipper-1",
  kind: "video",
  label: "Clipper 1",
  description: "",
  qualities: ["720p", "1080p"],
  defaultQuality: "720p",
  aspects: ["16:9"],
  durations: { min: 5, max: 10, default: 5 },
  audio: "none",
  // What an older server reads: nothing of the swap.
  inputs: { images: 0, videos: 0, audios: 0, firstFrame: true, lastFrame: false },
  modesByQuality: { "720p": ["text_to_video", "first_n_last_frames"], "1080p": ["text_to_video"] },
  prices: { "720p": { perSecond: true, credits: 40, silentCredits: 40 }, "1080p": 500 },
  modes: { "720p": [TEXT, FIRST, SWAP], "1080p": [TEXT] },
  brand: "google",
};

describe("the ways in from a catalog v2", () => {
  test("the catalog's list wins over the rules, a new mode included", () => {
    expect(mediaModes(clipper, "720p")).toEqual(["text", "first", "face_swap"]);
    expect(mediaModes(clipper, "1080p")).toEqual(["text"]);
    expect(isKnownMediaMode("face_swap")).toBe(false);
    expect(mediaModeSpec(clipper, "720p", "face_swap")).toEqual({
      mode: "face_swap",
      firstFrame: false,
      lastFrame: false,
      video: true,
      images: 1,
      videos: 0,
      audios: 0,
    });
    // A mode the quality doesn't list takes nothing, whatever the older fields say.
    expect(mediaModeSpec(clipper, "1080p", "first").firstFrame).toBe(false);
  });

  test("the request names the catalog's service mode", () => {
    expect(mediaServiceMode("face_swap", clipper, "720p")).toBe("face_swap");
    expect(mediaServiceMode("first", clipper, "720p")).toBe("first_n_last_frames");
    // Without the model, the page's names as before.
    expect(mediaServiceMode("frames")).toBe("first_n_last_frames");
    expect(mediaNamesMode(clipper, "1080p")).toBe(true);
    expect(mediaNamesMode({ ...clipper, modes: undefined, modesByQuality: undefined }, "720p")).toBe(false);
  });

  test("a quality that drops the mode falls back on the catalog's nearest", () => {
    expect(pickMediaMode(clipper, "1080p", "face_swap")).toBe("text");
    expect(pickMediaMode(clipper, "720p", "face_swap")).toBe("face_swap");
    const noText = { ...clipper, modes: { ...clipper.modes, "1080p": [FIRST] } };
    expect(pickMediaMode(noText, "1080p", "face_swap")).toBe("first");
  });

  test("its words are the catalog's, in the reader's language", () => {
    expect(mediaModeWords(clipper, "720p", "face_swap", "pt-BR")).toEqual({
      label: "Trocar rosto",
      hint: "Um vídeo e a foto do rosto.",
    });
    expect(mediaModeWords(clipper, "720p", "face_swap", "de")?.label).toBe("Swap a face");
    // The apps' own modes keep their own strings.
    expect(mediaModeWords(clipper, "720p", "first", "pt")).toBeNull();
  });

  test("a new mode that takes files waits for them, and a dropped clip finds it", () => {
    const spec = mediaModeSpec(clipper, "720p", "face_swap");
    expect(mediaMissing(spec, NO_MEDIA_FILES)).toBe("videoReference");
    const clip = { token: "ref_1", kind: "video" as const, name: "a.mp4", url: "blob:a" };
    const withClip: MediaFileSet = fitMediaFiles({ ...NO_MEDIA_FILES, videos: [clip] }, spec);
    expect(withClip.video?.token).toBe("ref_1");
    expect(mediaModeFor(clipper, "720p", "video")).toBe("face_swap");
  });
});

describe("prices with reference pictures", () => {
  const image: MediaModel = {
    id: "gpt-image-2-6",
    kind: "image",
    label: "GPT Image 2.6",
    description: "",
    qualities: ["1K", "2K"],
    defaultQuality: "1K",
    aspects: ["1:1"],
    maxRefs: 8,
    prices: { "1K": 40, "2K": 80 },
  };

  test("an older catalog leaves them to the service's quote", () => {
    expect(mediaPrice(image, {})).toBe(40);
    expect(mediaPrice(image, { refs: ["ref_1"] })).toBeNull();
  });

  test("a catalog v2 says what each adds, past the free ones", () => {
    const v2 = { ...image, refPrices: { "1K": { free: 0, credits: 12.5775 } } };
    expect(mediaPrice(v2, { refs: ["a", "b"] })).toBe(65);
    // Rounded once, as the service does: 10.4 + 0.4 is 11, where 10 + 0.4 would read 10.
    const unrounded = { ...image, prices: { "1K": 10 }, refPrices: { "1K": { free: 0, credits: 0.4, base: 10.4 } } };
    expect(mediaPrice(unrounded, { refs: ["a"] })).toBe(11);
    // A quality the rule doesn't name: they cost nothing there.
    expect(mediaPrice(v2, { quality: "2K", refs: ["a"] })).toBe(80);
    const h3 = {
      ...clipper,
      refPrices: { "720p": { free: 5, credits: 44 } },
    };
    expect(mediaPrice(h3, { seconds: 5, refs: ["1", "2", "3", "4", "5"] })).toBe(200);
    expect(mediaPrice(h3, { seconds: 5, refs: ["1", "2", "3", "4", "5", "6", "7"] })).toBe(288);
  });
});

describe("the maker from the catalog", () => {
  test("its brand wins over the name, a name it doesn't know keeps the rules", () => {
    expect(modelBrand(clipper.brand, clipper.id, clipper.label)).toBe("google");
    expect(modelBrand("not-a-maker-we-draw", "seedance-9", "Seedance 9")).toBe("bytedance");
  });
});
