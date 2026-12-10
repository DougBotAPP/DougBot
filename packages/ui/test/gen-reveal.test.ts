import { expect, test } from "bun:test";
import {
  DOUG_CELLS,
  DOUG_PIXELS,
  DOUG_SHUT_ROW,
  ditherPass,
  dougCells,
  dougPlace,
  GEN_SCENE_MIN,
  type GenTone,
  genSceneScale,
  paintWaiting,
  pixelWords,
  REVEAL_PASSES,
  REVEAL_TOTAL_MS,
  revealAt,
  waitProgress,
} from "../src/gen-reveal";

test("the Doug is a square of 22 cells with two eyes of 2 by 4, one either side of the middle", () => {
  expect(DOUG_PIXELS.length).toBe(DOUG_CELLS);
  for (const row of DOUG_PIXELS) expect(row.length).toBe(DOUG_CELLS);
  const eyes = dougCells("e");
  expect(eyes.length).toBe(16);
  const cols = [...new Set(eyes.map(([i]) => i))].sort((a, b) => a - b);
  expect(cols).toEqual([7, 8, 13, 14]);
  // Mirrored about the middle, and the shut eye's row is one of theirs.
  for (const c of cols) expect(cols).toContain(DOUG_CELLS - 1 - c);
  expect(eyes.some(([, j]) => j === DOUG_SHUT_ROW)).toBe(true);
});

test("the pixel font writes the wait's words in every Latin language the apps speak, marks included", () => {
  for (const words of [
    "Gerando sua imagem",
    "Gerando seu vídeo",
    "Generating your image",
    "Génération de votre vidéo",
    "Ihr Video wird erstellt",
    "Generowanie twojego obrazu",
    "Görselin oluşturuluyor",
    "Generazione dell'immagine",
  ])
    expect({ words, drawn: pixelWords(words) !== null }).toEqual({ words, drawn: true });
  // The accent is drawn over the letter, never in place of it.
  const i = pixelWords("I")?.[0] ?? [];
  const accented = pixelWords("Í")?.[0] ?? [];
  expect(accented.length).toBeGreaterThan(i.length);
  expect(accented.some(([, y]) => y < 0)).toBe(true);
  // A script the font lacks says so, and the apps write it in their own type.
  expect(pixelWords("画像を生成中")).toBeNull();
  expect(pixelWords("Создаём изображение")).toBeNull();
});

test("a frame of the wait paints the Doug, its eyes and the words, and stays inside the picture", () => {
  const seen = new Map<GenTone, number>();
  let outside = 0;
  const width = 774;
  const height = 424;
  paintWaiting(
    (tone, x, y, w, h) => {
      seen.set(tone, (seen.get(tone) ?? 0) + 1);
      if (tone !== "halo" && (x < 0 || y < 0 || x + w > width || y + h > height)) outside++;
    },
    { t: 2, width, height, unit: 2, words: pixelWords("Gerando sua imagem") },
  );
  for (const tone of ["head", "eye", "words", "halo"] as const) expect(seen.get(tone) ?? 0).toBeGreaterThan(0);
  expect((seen.get("lime") ?? 0) + (seen.get("limeDim") ?? 0)).toBe(dougCells("l").length);
  expect(outside).toBe(0);
});

test("a pass is the ordered dither of the picture's own levels, the same every time", () => {
  const cols = 8;
  const rows = 4;
  const rgba = new Uint8ClampedArray(cols * rows * 4);
  for (let n = 0; n < cols * rows; n++) rgba.set([n * 7, n * 5, n * 3, 255], n * 4);
  const bit = ditherPass(rgba, cols, rows, "bit");
  // Two tones only, and both of them.
  const tones = new Set<string>();
  for (let n = 0; n < cols * rows; n++) tones.add(`${bit[n * 4]},${bit[n * 4 + 1]},${bit[n * 4 + 2]}`);
  expect(tones.size).toBe(2);
  expect([...ditherPass(rgba, cols, rows, "many")]).toEqual([...ditherPass(rgba, cols, rows, "many")]);
  for (let n = 0; n < cols * rows; n++) expect(bit[n * 4 + 3]).toBe(255);
});

test("the arrival opens, sweeps each pass down in turn, and ends on the photo", () => {
  expect(revealAt(0)).toEqual({ phase: "open", open: 0 });
  const first = revealAt(200);
  expect(first.phase).toBe("sweep");
  if (first.phase === "sweep") expect(first.from).toBe(0);
  const last = revealAt(REVEAL_TOTAL_MS - 1);
  expect(last.phase === "sweep" && last.from === REVEAL_PASSES.length - 1).toBe(true);
  expect(revealAt(REVEAL_TOTAL_MS).phase).toBe("done");
  expect(REVEAL_TOTAL_MS).toBeLessThan(2500);
  // The bar never fills by itself.
  expect(waitProgress(10 * 60_000, 25_000)).toBeLessThan(1);
});

test("the scene is whole on a large card and shrinks with a small one, never past its floor", () => {
  expect(genSceneScale(416, 416)).toBe(1);
  expect(genSceneScale(640, 360)).toBe(0.9);
  expect(genSceneScale(320, 320)).toBe(0.8);
  expect(genSceneScale(200, 200)).toBe(GEN_SCENE_MIN);
  expect(genSceneScale(0, 0)).toBe(1);
  // A smaller scene draws a smaller Doug, still in the picture's middle.
  const full = dougPlace(320, 320, 1);
  const small = dougPlace(320, 320, genSceneScale(320, 320));
  expect(small.size).toBeLessThan(full.size);
  expect(small.x + small.size / 2).toBeCloseTo(full.x + full.size / 2, 0);
});
