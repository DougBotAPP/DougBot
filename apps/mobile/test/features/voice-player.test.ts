import { describe, expect, test } from "bun:test";
import {
  BAR_FLOOR,
  barCount,
  barsOf,
  clockSeconds,
  fractionAt,
  LIVE_BARS,
  meterLevel,
  micNext,
  micReplay,
  pushLevel,
} from "../../src/features/voice/player-rules";

/**
 * The one voice note of the app and its recording (docs/adr/doug-0057-redesign-vidro-celular.md; ADR 0100;
 * docs/adr/doug-0034-whatsapp-files.md): the bars, the clock, the scrub, the live wave and the microphone's states.
 */

describe("the shared player", () => {
  test("WhatsApp's 0–100 and the app's 0–1 draw the same shape, the loudest at full height", () => {
    const wa = barsOf([0, 50, 100, 25], "x", 2);
    const app = barsOf([0, 0.5, 1, 0.25], "x", 2);
    expect(wa).toEqual(app);
    expect(wa).toEqual([0.5, 1]);
    expect(barsOf([0, 0, 0], "x", 4).every((b) => b >= BAR_FLOOR)).toBe(true);
  });

  test("with no loudness, each note keeps a calm shape of its own", () => {
    expect(barsOf(null, "a", 12)).toEqual(barsOf(undefined, "a", 12));
    expect(barsOf(null, "a", 12)).not.toEqual(barsOf(null, "b", 12));
    expect(barsOf(null, "a", 0)).toEqual([]);
  });

  test("as many bars as fit, never fewer than eight once laid out", () => {
    expect(barCount(0)).toBe(0);
    expect(barCount(200)).toBe(40);
    expect(barCount(10)).toBe(8);
  });

  test("the clock says the whole length at rest, where it is once started", () => {
    expect(clockSeconds(21_000, 0, false)).toBe(21);
    expect(clockSeconds(21_000, 0.5, true)).toBe(10.5);
    expect(clockSeconds(21_000, 2, true)).toBe(21);
  });

  test("a drag or a tap on the wave goes to that spot, never past the end", () => {
    expect(fractionAt(50, 200)).toBe(0.25);
    expect(fractionAt(-5, 200)).toBe(0);
    expect(fractionAt(500, 200)).toBe(0.999);
    expect(fractionAt(10, 0)).toBe(0);
  });
});

describe("recording", () => {
  test("the microphone's level: silence at the floor, a voice up the bar, full at 0 dB", () => {
    expect(meterLevel(-160)).toBe(BAR_FLOOR);
    expect(meterLevel(undefined)).toBe(BAR_FLOOR);
    expect(meterLevel(Number.NaN)).toBe(BAR_FLOOR);
    expect(meterLevel(-25)).toBe(0.5);
    expect(meterLevel(0)).toBe(1);
    expect(meterLevel(6)).toBe(1);
  });

  test("the live wave keeps the newest readings, the oldest leaving at the left", () => {
    let levels: number[] = [];
    for (let i = 0; i < LIVE_BARS + 5; i++) levels = pushLevel(levels, i);
    expect(levels).toHaveLength(LIVE_BARS);
    expect(levels[0]).toBe(5);
    expect(levels.at(-1)).toBe(LIVE_BARS + 4);
  });

  test("held: let go sends, slid left drops, slid up locks", () => {
    expect(micNext("idle", "press")).toEqual({ phase: "hold", outcome: null });
    expect(micNext("hold", "release")).toEqual({ phase: "idle", outcome: "send" });
    expect(micNext("hold", "cancel")).toEqual({ phase: "idle", outcome: "drop" });
    expect(micNext("hold", "lock")).toEqual({ phase: "locked", outcome: null });
  });

  test("locked: letting go keeps recording, only the trash or send end it", () => {
    expect(micNext("locked", "release")).toEqual({ phase: "locked", outcome: null });
    expect(micNext("locked", "cancel")).toEqual({ phase: "locked", outcome: null });
    expect(micNext("locked", "drop")).toEqual({ phase: "idle", outcome: "drop" });
    expect(micNext("locked", "send")).toEqual({ phase: "idle", outcome: "send" });
  });

  test("what the finger did while the recorder started is played back in order, so a lock is never lost", () => {
    // Slid up to the lock and let go before it recorded: it stays locked, the trash or send end it.
    expect(micReplay("hold", ["lock", "release"])).toEqual({ phase: "locked", outcome: null });
    // Let go at once: nothing worth keeping (the take is too short, the hint is owed).
    expect(micReplay("hold", ["release"])).toEqual({ phase: "idle", outcome: "send" });
    // Slid away, then let go: dropped, and the release after it changes nothing.
    expect(micReplay("hold", ["cancel", "release"])).toEqual({ phase: "idle", outcome: "drop" });
    expect(micReplay("hold", [])).toEqual({ phase: "hold", outcome: null });
    expect(micReplay("locked", ["release"])).toEqual({ phase: "locked", outcome: null });
  });

  test("at the longest a note may be it goes whatever the phase; a recorder that failed rests", () => {
    expect(micNext("hold", "full")).toEqual({ phase: "idle", outcome: "send" });
    expect(micNext("locked", "full")).toEqual({ phase: "idle", outcome: "send" });
    expect(micNext("idle", "full")).toEqual({ phase: "idle", outcome: null });
    expect(micNext("hold", "failed")).toEqual({ phase: "idle", outcome: null });
    expect(micNext("idle", "send")).toEqual({ phase: "idle", outcome: null });
  });
});
