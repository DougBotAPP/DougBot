import { expect, test } from "bun:test";
import { SAVE_GAP_MS, saveSpaced } from "@/components/artifacts/fileSaver";

test("files saved from one click go out in order, spaced apart: a browser drops downloads fired at once", async () => {
  const saved: { name: string; at: number }[] = [];
  const started = performance.now();
  await saveSpaced(["a.pdf", "b.pdf", "c.pdf"], (name) => {
    saved.push({ name, at: performance.now() - started });
  });
  expect(saved.map((s) => s.name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
  // Timers may fire a millisecond early.
  expect((saved[1]?.at ?? 0) - (saved[0]?.at ?? 0)).toBeGreaterThanOrEqual(SAVE_GAP_MS - 5);
  expect((saved[2]?.at ?? 0) - (saved[1]?.at ?? 0)).toBeGreaterThanOrEqual(SAVE_GAP_MS - 5);
});

test("one file leaves at once", async () => {
  const started = performance.now();
  await saveSpaced(["a.pdf"], () => {});
  expect(performance.now() - started).toBeLessThan(SAVE_GAP_MS);
});
