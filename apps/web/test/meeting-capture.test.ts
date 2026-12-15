import { describe, expect, test } from "bun:test";
import { FRAME_MS, type Piece, PieceCutter, RATE, wavBase64 } from "@/meetings/capture-cut";

const FRAME = (RATE * FRAME_MS) / 1000;
const loud = (level = 3_000) => Int16Array.from({ length: FRAME }, (_, i) => (i % 2 ? level : -level));
const silence = () => new Int16Array(FRAME);

function cutter() {
  const pieces: Piece[] = [];
  const cut = new PieceCutter((p) => pieces.push(p));
  let at = 0;
  const feed = (ms: number, frame: () => Int16Array) => {
    for (let t = 0; t < ms; t += FRAME_MS) {
      cut.push(frame(), at);
      at += FRAME_MS;
    }
  };
  return { pieces, cut, feed, skip: (ms: number) => (at += ms), now: () => at };
}
const lengthMs = (p: Piece) => (p.pcm.length / RATE) * 1000;

describe("cutting a recording into pieces", () => {
  test("silence makes none, however long", () => {
    const { pieces, cut, feed } = cutter();
    feed(60_000, silence);
    cut.flush();
    expect(pieces).toHaveLength(0);
  });

  test("a sentence is one piece, from its start to its pause", () => {
    const { pieces, feed } = cutter();
    feed(3_000, silence);
    feed(5_000, loud);
    feed(2_000, silence);
    expect(pieces).toHaveLength(1);
    // A breath before and after, and none of the silence around.
    expect(pieces[0]!.startMs).toBeGreaterThan(2_500);
    expect(pieces[0]!.startMs).toBeLessThanOrEqual(3_000);
    expect(lengthMs(pieces[0]!)).toBeGreaterThanOrEqual(5_000);
    expect(lengthMs(pieces[0]!)).toBeLessThan(5_700);
  });

  test("a short answer waits for a longer pause, so it isn't cut from what follows", () => {
    const { pieces, feed } = cutter();
    feed(800, loud);
    feed(800, silence);
    feed(1_000, loud);
    expect(pieces).toHaveLength(0);
    feed(1_600, silence);
    expect(pieces).toHaveLength(1);
  });

  test("somebody who never pauses is cut in the quietest moment, with nothing lost", () => {
    const { pieces, cut, feed } = cutter();
    feed(13_000, loud);
    feed(40, () => loud(250));
    feed(27_000, loud);
    cut.flush();
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    expect(lengthMs(pieces[0]!)).toBe(13_040);
    for (const p of pieces) expect(lengthMs(p)).toBeLessThanOrEqual(15_000);
    expect(pieces.reduce((n, p) => n + lengthMs(p), 0)).toBe(40_040);
  });

  test("a click is nothing to transcribe", () => {
    const { pieces, feed } = cutter();
    feed(80, loud);
    feed(3_000, silence);
    expect(pieces).toHaveLength(0);
  });

  test("a tab that stops sending sound ends what was being said", () => {
    const { pieces, cut, feed, skip, now } = cutter();
    feed(2_000, loud);
    skip(500);
    cut.settle(now());
    expect(pieces).toHaveLength(0);
    skip(2_000);
    cut.settle(now());
    expect(pieces).toHaveLength(1);
  });

  test("goes as 16-bit mono WAV at 16 kHz, what the server takes", () => {
    const bytes = Uint8Array.from(atob(wavBase64(new Int16Array([1, -2, 300]))), (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(24, true)).toBe(16_000);
    expect([view.getUint16(22, true), view.getUint16(34, true)]).toEqual([1, 16]);
    expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([1, -2, 300]);
  });
});
