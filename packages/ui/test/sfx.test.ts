import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isSoundStyle, SOUND_STYLES, SOUNDS } from "../src/sfx/sounds";
import { soundUrl } from "../src/sfx/urls";

const folder = new URL("../src/sfx/files/", import.meta.url);
/** 128 kbit/s at a constant rate: 16 bytes are a millisecond. */
const BYTES_PER_SECOND = 16_000;

describe("the app's sounds", () => {
  test("every style has every sound, and no file is left over", () => {
    const named = SOUND_STYLES.flatMap((style) => SOUNDS.map((name) => `${style}-${name}.mp3`));
    expect(readdirSync(folder).sort()).toEqual(named.sort());
  });

  for (const style of SOUND_STYLES)
    test(`${style}: every file is a short MP3 and no two are the same`, () => {
      const seen = new Set<string>();
      for (const name of SOUNDS) {
        const bytes = readFileSync(fileURLToPath(soundUrl(style, name)));
        // An MPEG-1 Layer III frame at 128 kbit/s, 44.1 kHz, mono, with no tag before it.
        expect([bytes[0], (bytes[1] as number) & 0xfe, (bytes[2] as number) & 0xfc, (bytes[3] as number) >> 6]).toEqual(
          [0xff, 0xfa, 0x90, 3],
        );
        expect(bytes.length / BYTES_PER_SECOND).toBeGreaterThan(0.05);
        expect(bytes.length / BYTES_PER_SECOND).toBeLessThan(1.8);
        seen.add(Bun.hash(bytes).toString());
      }
      expect(seen.size).toBe(SOUNDS.length);
    });

  test("a style kept from before the recordings is no style now, so the default plays", () => {
    for (const old of ["tactile", "sky", "pixel", "off", null]) expect(isSoundStyle(old)).toBe(false);
    for (const style of SOUND_STYLES) expect(isSoundStyle(style)).toBe(true);
  });
});
