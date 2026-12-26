import { describe, expect, test } from "bun:test";
import { BufferBudget, SessionBuffer } from "./buffer";

describe("SessionBuffer.eventsAfter", () => {
  test("returns empty on empty buffer, idle polls, and NaN", () => {
    const buf = new SessionBuffer();
    expect(buf.eventsAfter(0)).toEqual([]);
    expect(buf.eventsAfter(-5)).toEqual([]);
    expect(buf.eventsAfter(Number.NaN)).toEqual([]);

    for (let i = 0; i < 5; i++) buf.push({ kind: "tick", i });

    expect(buf.eventsAfter(5)).toEqual([]);
    expect(buf.eventsAfter(99)).toEqual([]);
    expect(buf.eventsAfter(Number.POSITIVE_INFINITY)).toEqual([]);
    expect(buf.eventsAfter(Number.NaN)).toEqual([]);
  });

  test("returns exact ascending slices for full, partial, negative, and fractional cursors", () => {
    const buf = new SessionBuffer();
    for (let i = 1; i <= 5; i++) buf.push({ kind: "tick", i });

    expect(buf.eventsAfter(0).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(buf.eventsAfter(-10).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(buf.eventsAfter(3).map((e) => e.seq)).toEqual([4, 5]);
    expect(buf.eventsAfter(2.5).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(buf.eventsAfter(4).map((e) => e.seq)).toEqual([5]);
  });

  test("tracks minSeq accurately across partial ack, full drain, clear, and refill", () => {
    const buf = new SessionBuffer();
    for (let i = 1; i <= 5; i++) buf.push({ kind: "tick", i });

    buf.ack(2);
    expect(buf.eventsAfter(0).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(buf.eventsAfter(2).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(buf.eventsAfter(3).map((e) => e.seq)).toEqual([4, 5]);

    buf.ack(5);
    expect(buf.eventsAfter(0)).toEqual([]);

    const s6 = buf.push({ kind: "tick", i: 6 });
    const s7 = buf.push({ kind: "tick", i: 7 });
    expect([s6, s7]).toEqual([6, 7]);
    expect(buf.eventsAfter(0).map((e) => e.seq)).toEqual([6, 7]);
    expect(buf.eventsAfter(6).map((e) => e.seq)).toEqual([7]);

    buf.clear();
    expect(buf.eventsAfter(0)).toEqual([]);

    const s8 = buf.push({ kind: "tick", i: 8 });
    expect(s8).toBe(8);
    expect(buf.eventsAfter(0).map((e) => e.seq)).toEqual([8]);
    expect(buf.eventsAfter(7).map((e) => e.seq)).toEqual([8]);
  });

  test("handles audio eviction gaps, head eviction, and sparse oversized drops", () => {
    const buf = new SessionBuffer(10);
    const s1 = buf.push({ kind: "status" });
    const s2 = buf.push({ kind: "audio_ready" }, { bytes: new Uint8Array(6), contentType: "audio/webm" });
    const s3 = buf.push({ kind: "status" });
    const s4 = buf.push({ kind: "audio_ready" }, { bytes: new Uint8Array(6), contentType: "audio/webm" });

    // s2 (middle audio) evicted while s1 stays as minSeq.
    expect([s1, s2, s3, s4]).toEqual([1, 2, 3, 4]);
    expect(buf.getAudio(s2)).toBeNull();
    expect(buf.eventsAfter(0).map((e) => e.seq)).toEqual([1, 3, 4]);
    expect(buf.eventsAfter(1).map((e) => e.seq)).toEqual([3, 4]);
    expect(buf.eventsAfter(2).map((e) => e.seq)).toEqual([3, 4]);

    // Drop several oversized audio frames so seq advances far beyond entry count (sparse fallback path).
    for (let i = 0; i < 20; i++) {
      buf.push({ kind: "audio_ready" }, { bytes: new Uint8Array(11), contentType: "audio/webm" });
    }
    const tail = buf.push({ kind: "status" });
    expect(tail).toBe(25);
    expect(buf.eventsAfter(0).map((e) => e.seq)).toEqual([1, 3, 4, 25]);
    expect(buf.eventsAfter(24).map((e) => e.seq)).toEqual([25]);
    expect(buf.eventsAfter(25)).toEqual([]);
  });

  test("handles global BufferBudget evictions across sessions and subsequent pushes", () => {
    const budget = new BufferBudget(300);
    const a = new SessionBuffer(200, budget);
    const b = new SessionBuffer(200, budget);

    const a1 = a.push({ kind: "audio_ready" }, { bytes: new Uint8Array(60), contentType: "audio/webm" });
    const a2 = a.push({ kind: "audio_ready" }, { bytes: new Uint8Array(60), contentType: "audio/webm" });
    expect(a.eventsAfter(0).map((e) => e.seq)).toEqual([a1, a2]);

    // Pushing into b evicts a1 first, advancing a's minSeq to a2.
    b.push({ kind: "audio_ready" }, { bytes: new Uint8Array(60), contentType: "audio/webm" });
    expect(a.eventsAfter(0).map((e) => e.seq)).toEqual([a2]);

    // Another push into b evicts a2 as well, leaving a empty.
    b.push({ kind: "audio_ready" }, { bytes: new Uint8Array(60), contentType: "audio/webm" });
    expect(a.eventsAfter(0)).toEqual([]);

    // Releasing b and pushing again into a resets minSeq to the new seq.
    b.clear();
    const a3 = a.push({ kind: "status" });
    expect(a.eventsAfter(0).map((e) => e.seq)).toEqual([a3]);
    expect(a.eventsAfter(a2).map((e) => e.seq)).toEqual([a3]);
  });

  test("waitForEvents returns immediately on push and empty on idle timeout", async () => {
    const buf = new SessionBuffer();
    const s1 = buf.push({ kind: "joined" });

    expect(await buf.waitForEvents(s1, 5)).toEqual([]);

    const waiting = buf.waitForEvents(s1, 500);
    const s2 = buf.push({ kind: "caption", text: "hello" });
    const received = await waiting;
    expect(received.map((e) => e.seq)).toEqual([s2]);
  });
});
