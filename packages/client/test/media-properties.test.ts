import { expect, test } from "bun:test";
import { mediaAspects, mediaInputs, mediaModeFor, mediaModes, mediaNamesMode } from "../src/media/inputs";
import { type MediaModeEntry, type MediaModel, mediaPrice } from "../src/media/types";

const model: MediaModel = {
  id: "m",
  label: "M",
  description: "",
  kind: "video",
  qualities: ["q"],
  defaultQuality: "q",
  aspects: ["1:1"],
  prices: { q: 20 },
  modesByQuality: { q: ["edit"] },
};

const empty = { images: 0, videos: 0, audios: 0, firstFrame: false, lastFrame: false };
const choices: MediaModeEntry[] = [
  { ...empty, id: "custom", service: "custom", images: 4, videos: 1, video: true, audios: 1 },
  { ...empty, id: "frames", service: "first_n_last_frames", firstFrame: true, lastFrame: true, video: false },
  { ...empty, id: "edit", service: "edit", video: true },
  { ...empty, id: "first", service: "first_n_last_frames", firstFrame: true, video: false },
  { ...empty, id: "references", service: "multi_reference", images: 2, videos: 1, audios: 3, video: false },
];

// ec329979b9, 15ca88c9f0. Catalog order breaks ties after the preferred modes for the file kind.
test("every subset of v2 modes defines both available slots and drop destinations", () => {
  for (let mask = 0; mask < 1 << choices.length; mask++) {
    for (const order of [choices, [...choices].reverse()]) {
      const entries = order.filter((_, i) => mask & (1 << i));
      const m = { ...model, modes: { q: entries } };
      const ids = entries.map((e) => e.id);
      expect(mediaModes(m)).toEqual(ids);
      expect(mediaNamesMode(m, undefined)).toBe(entries.length > 0);
      const firstFrame = ids.includes("first") || ids.includes("frames");
      const images = Math.max(0, ...entries.map((e) => e.images));
      const videos = Math.max(0, ...entries.map((e) => e.videos + Number(e.video)));
      const audios = Math.max(0, ...entries.map((e) => e.audios));
      expect(mediaInputs(m)).toEqual({
        firstFrame,
        lastFrame: ids.includes("frames"),
        images,
        videos,
        audios,
        framesOrRefs: firstFrame && images + videos + audios > 0,
      });
      const firstOf = (...names: string[]) => names.find((name) => ids.includes(name)) ?? null;
      expect(mediaModeFor(m, undefined, "image")).toBe(
        firstOf("first", "references", ...ids.filter((id) => id === "frames" || id === "custom")),
      );
      expect(mediaModeFor(m, undefined, "video")).toBe(firstOf("references", "edit", "custom"));
      expect(mediaModeFor(m, undefined, "audio")).toBe(firstOf("references", "custom"));
    }
  }
});

test("only catalog keys supply quality overrides, even for names inherited by ordinary objects", () => {
  for (const quality of ["constructor", "toString", "__proto__", "valueOf"]) {
    const m = { ...model, modes: {}, aspectsByQuality: {}, refPrices: {} };
    expect(mediaPrice(m, { quality })).toBeNull();
    expect(mediaAspects(m, quality)).toEqual(model.aspects);
    expect(mediaModes(m, quality)).toEqual([]);
    expect(mediaInputs(m, quality)).toEqual({ ...empty, framesOrRefs: false });
    expect(mediaPrice({ ...m, prices: { [quality]: 18 } }, { quality, refs: ["a"] })).toBe(18);
  }
});

// 84979ea706, ec329979b9. Integer quarter credits give an independent exact oracle including both tie directions.
test("duration buckets, audio and paid references contribute before rounding once", () => {
  const durations = { min: 2, max: 8, fixed: [2, 5, 8], default: 5 };
  for (const audio of ["always", "optional", "none"] as const) {
    for (const sound of [undefined, true, false]) {
      for (const perSecond of [true, false]) {
        const m = {
          ...model,
          durations,
          audio,
          prices: { q: { perSecond, credits: 11.25, silentCredits: 4.5 } },
          refPrices: { q: { free: 1, credits: 0.75 } },
        };
        for (const seconds of [undefined, 1, 2.4, 2.5, 5, 6, 8, 10]) {
          for (let count = 0; count <= 6; count++) {
            const units = !perSecond ? 1 : (seconds ?? 5) < 2.5 ? 2 : (seconds ?? 5) < 5.5 ? 5 : 8;
            const rate = audio === "always" || (audio === "optional" && sound !== false) ? 45 : 18;
            const quarters = rate * units + 3 * Math.max(count - 1, 0);
            const expected = Math.max(10, Math.floor((quarters + (quarters % 8 === 2 ? 1 : 2)) / 4));
            const input = { seconds, audio: sound, refs: Array<string>(count).fill("a") };
            expect(mediaPrice(m, input)).toBe(expected);
            expect(mediaPrice(m, { ...input, videoRefs: ["b"] })).toBeNull();
            if (count) expect(mediaPrice({ ...m, refPrices: undefined }, input)).toBeNull();
          }
        }
      }
    }
  }
});

test("a repeated catalog id never selects slots hidden by its first occurrence", () => {
  for (const id of ["custom", "references"]) {
    const first = { ...empty, id, service: id, video: false };
    const repeated = { ...first, audios: 1 };
    const last = { ...repeated, id: "last" };
    for (const entries of [
      [first, repeated],
      [first, repeated, last],
      [repeated, first, last],
    ]) {
      const m = { ...model, modes: { q: entries } };
      expect(mediaModeFor(m, "q", "audio")).toBe(entries[0] === repeated ? id : entries.includes(last) ? "last" : null);
    }
  }
});
