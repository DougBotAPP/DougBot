import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler, useState } from "react";
import { VoicePlayer, type VoicePlayerProps } from "../src/components/VoicePlayer";
import { peaksOf } from "../src/components/voice-recorder";
import { drawVoiceWave, waveAt } from "../src/components/voice-wave";

const realAudio = globalThis.Audio;
afterEach(() => {
  cleanup();
  globalThis.Audio = realAudio;
});

/** The media elements the player makes; `fail()` is a load that went wrong (a 503, a dropped connection). */
function fakeAudio(play: () => Promise<void> = () => Promise.resolve()) {
  const made: { src: string; fail: () => void; el: { playbackRate: number } }[] = [];
  globalThis.Audio = class {
    currentTime = 0;
    playbackRate = 1;
    onerror: (() => void) | null = null;
    onended: (() => void) | null = null;
    constructor(readonly src: string) {
      made.push({ src, fail: () => this.onerror?.(), el: this });
    }
    play = play;
    pause() {}
  } as unknown as typeof Audio;
  return made;
}

const labels: VoicePlayerProps["labels"] = {
  play: "Ouvir",
  pause: "Pausar",
  seek: "Posição",
  speed: (s) => `Velocidade ${s}`,
  expired: "Áudio expirado",
  showText: "Ver texto",
  hideText: "Ocultar texto",
  cantPlay: "Não deu para tocar o áudio.",
  retry: "Tentar de novo",
};
const player = (props: Partial<VoicePlayerProps> = {}) =>
  render(<VoicePlayer src="/a" peaks={[0.2, 0.8]} durationMs={12_000} labels={labels} {...props} />);

describe("VoicePlayer", () => {
  test("one line of the words under the wave, opened in place and closed again", () => {
    player({ words: "as palavras" });
    expect(screen.getByRole("button", { name: "Ver texto" }).textContent).toBe("as palavras");
    fireEvent.click(screen.getByRole("button", { name: "Ver texto" }));
    expect(screen.queryByRole("button", { name: "Ver texto" })).toBeNull();
    expect(document.querySelector(".ac-voice__words p")?.textContent).toBe("as palavras");
    fireEvent.click(screen.getByRole("button", { name: "Ocultar texto" }));
    expect(screen.getByRole("button", { name: "Ver texto" })).toBeTruthy();
  });

  test("no words, no button", () => {
    player({ words: null });
    expect(screen.queryByRole("button", { name: "Ver texto" })).toBeNull();
  });

  test("expired: no play, no seek, says so, and the words still open", () => {
    player({ expired: true, words: "as palavras" });
    expect(screen.queryByRole("button", { name: "Ouvir" })).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(document.body.textContent).toContain("Áudio expirado");
    expect(screen.getByRole("button", { name: "Ver texto" })).toBeTruthy();
  });

  test("one that didn't load says so, and trying again loads it anew", async () => {
    const made = fakeAudio();
    player({ isGone: async () => false });
    fireEvent.click(screen.getByRole("button", { name: "Ouvir" }));
    await act(async () => made[0]?.fail());
    expect((await screen.findByRole("alert")).textContent).toContain("Não deu para tocar o áudio.");
    expect(screen.getByRole("button", { name: "Ouvir" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tentar de novo" }));
    // A new element: a new request, not the failed one again.
    expect(made.map((a) => a.src)).toEqual(["/a", "/a"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Pausar" })).toBeTruthy();
  });

  test("a pause before it started isn't a failure", async () => {
    fakeAudio(() => Promise.reject(Object.assign(new Error("interrupted"), { name: "AbortError" })));
    player({ isGone: async () => false });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Ouvir" })));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  test("a speed its caller keeps: every player shows the new one, and the one playing takes it without starting over", async () => {
    const made = fakeAudio();
    function Two() {
      const [speed, setSpeed] = useState(1);
      return (
        <>
          <VoicePlayer src="/a" peaks={[0.2]} durationMs={12_000} labels={labels} speed={speed} onSpeed={setSpeed} />
          <VoicePlayer src="/b" peaks={[0.2]} durationMs={12_000} labels={labels} speed={speed} onSpeed={setSpeed} />
        </>
      );
    }
    render(<Two />);
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Ouvir" })[0] as HTMLElement));
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Velocidade 1" })[1] as HTMLElement));
    expect(screen.getAllByRole("button", { name: "Velocidade 1.5" }).map((b) => b.textContent)).toEqual([
      "1.5×",
      "1.5×",
    ]);
    expect(made.map((a) => [a.src, a.el.playbackRate])).toEqual([["/a", 1.5]]);
    expect(screen.getByRole("button", { name: "Pausar" })).toBeTruthy();
  });

  test("with no speed from its caller it keeps its own", () => {
    player();
    fireEvent.click(screen.getByRole("button", { name: "Velocidade 1" }));
    expect(screen.getByRole("button", { name: "Velocidade 1.5" }).textContent).toBe("1.5×");
  });

  test("playback quantizes React commits to displayed seconds while keeping paused >0 state distinct from 0", () => {
    const made = fakeAudio();
    let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextId = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextId++;
      rafQueue.push({ id, cb });
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      rafQueue = rafQueue.filter((q) => q.id !== id);
    };
    try {
      let commits = 0;
      const { container } = render(
        <Profiler id="voice" onRender={() => commits++}>
          <VoicePlayer src="/a" peaks={[0.2, 0.8]} durationMs={12_000} labels={labels} />
        </Profiler>,
      );
      expect(container.querySelector(".ac-voice__time")?.textContent).toBe("0:12");
      commits = 0;
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: "Ouvir" }));
      });
      const el = made[0]?.el as unknown as { currentTime: number };
      for (let f = 1; f <= 180; f++) {
        el.currentTime = f / 60;
        const batch = rafQueue.splice(0);
        act(() => {
          for (const item of batch) item.cb(f * 16.67);
        });
      }
      // 3 seconds of 60fps playback produces at most ~5 React commits (not 180).
      expect(commits).toBeLessThanOrEqual(6);
      expect(container.querySelector(".ac-voice__time")?.textContent).toBe("0:03");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });
});

describe("peaksOf", () => {
  test("at most 48 bars, scaled to the loudest", () => {
    const peaks = peaksOf(Array.from({ length: 500 }, (_, i) => (i % 100) / 200));
    expect(peaks.length).toBe(48);
    expect(Math.max(...peaks)).toBe(1);
  });
  test("a short recording keeps what it has", () => {
    expect(peaksOf([0.1, 0.2]).length).toBe(2);
    expect(peaksOf([])).toEqual([]);
  });
});

describe("the wave's handle", () => {
  /** A canvas `width` wide whose context keeps what was drawn: each bar's left edge, width and fill, each dot. */
  function drawn(width: number, progress: number) {
    const bars: { x: number; w: number; fill: string }[] = [];
    const dots: { x: number; r: number }[] = [];
    const g = {
      fillStyle: "",
      setTransform() {},
      clearRect() {},
      beginPath() {},
      fill() {},
      roundRect(x: number, _y: number, w: number) {
        bars.push({ x, w, fill: g.fillStyle });
      },
      arc(x: number, _y: number, r: number) {
        dots.push({ x, r });
      },
    };
    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "clientWidth", { value: width });
    Object.defineProperty(canvas, "clientHeight", { value: 30 });
    canvas.getContext = (() => g) as unknown as HTMLCanvasElement["getContext"];
    canvas.getBoundingClientRect = () => ({ left: 100, width }) as DOMRect;
    // The played and unplayed tones come from the canvas's style, which this DOM doesn't cascade.
    const style = spyOn(globalThis, "getComputedStyle").mockImplementation(
      () => ({ color: "", getPropertyValue: (p: string) => (p === "--voice-on" ? "#111" : "#999") }) as never,
    );
    try {
      drawVoiceWave(canvas, [0.2, 0.9, 0.5, 0.7], { progress, handle: true });
    } finally {
      style.mockRestore();
    }
    return { canvas, bars, dots };
  }

  test("stands flush with the left edge before the first bar at 0:00 and flush with the right one after the last at the end, like WhatsApp's dot", () => {
    // Every width the bars leave 0 to 4px over on, and the players' own.
    for (const width of [200, 201, 202, 203, 204, 263, 276, 401]) {
      const start = drawn(width, 0);
      const end = drawn(width, 1);
      const first = start.bars[0] as { x: number };
      const last = end.bars.at(-1) as { x: number; w: number };
      const [atStart] = start.dots as [{ x: number; r: number }];
      const [atEnd] = end.dots as [{ x: number; r: number }];
      expect([width, atStart.x - atStart.r, atEnd.x + atEnd.r]).toEqual([width, 0, width]);
      // Never on a bar: 2px of room or more between it and the first bar, and the last bar and it.
      expect(first.x - (atStart.x + atStart.r)).toBeGreaterThanOrEqual(2);
      expect(atEnd.x - atEnd.r - (last.x + last.w)).toBeGreaterThanOrEqual(2);
      // The bars on whole pixels, the room at both ends within a pixel of each other.
      expect(Number.isInteger(first.x)).toBe(true);
      expect(Math.abs(first.x - (width - last.x - last.w))).toBeLessThanOrEqual(1);
      // Nothing is played at 0:00, all of it at the end.
      expect(new Set(start.bars.map((b) => b.fill)).size).toBe(1);
      expect(new Set(end.bars.map((b) => b.fill)).size).toBe(1);
      expect(start.bars[0]?.fill).not.toBe(end.bars[0]?.fill);
      // A press where the handle is goes there: 0 flush left, 1 flush right.
      expect(waveAt(start.canvas, 100 + atStart.x)).toBe(0);
      expect(waveAt(end.canvas, 100 + atEnd.x)).toBeCloseTo(1, 9);
    }
  });

  test("on the way, the handle's middle is where played bars end, and a press there keeps it there", () => {
    for (const progress of [0.1, 0.5, 0.9]) {
      const { canvas, bars, dots } = drawn(263, progress);
      const dot = dots[0] as { x: number };
      const played = bars.filter((b) => b.fill === bars[0]?.fill);
      const rest = bars.slice(played.length);
      expect((played.at(-1)?.x ?? 0) + 1.5).toBeLessThanOrEqual(dot.x);
      expect((rest[0]?.x ?? 0) + 1.5).toBeGreaterThan(dot.x);
      expect(waveAt(canvas, 100 + dot.x)).toBeCloseTo(progress, 9);
    }
  });
});

describe("the still wave (prefers-reduced-motion)", () => {
  /** Each bar's left edge and height, drawn `still` on a canvas `width` wide and 30 tall. */
  function still(peaks: number[], width = 120) {
    const bars: { x: number; h: number }[] = [];
    const g = {
      fillStyle: "",
      setTransform() {},
      clearRect() {},
      beginPath() {},
      fill() {},
      arc() {},
      roundRect(x: number, _y: number, _w: number, h: number) {
        bars.push({ x, h });
      },
    };
    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "clientWidth", { value: width });
    Object.defineProperty(canvas, "clientHeight", { value: 30 });
    canvas.getContext = (() => g) as unknown as HTMLCanvasElement["getContext"];
    const style = spyOn(globalThis, "getComputedStyle").mockImplementation(
      () => ({ color: "", getPropertyValue: () => "#111" }) as never,
    );
    try {
      drawVoiceWave(canvas, peaks, { live: true, still: true });
    } finally {
      style.mockRestore();
    }
    return bars;
  }

  test("its bars keep their places and only grow with the latest level, nothing slides in", () => {
    const quiet = still([0.9, 0.1]);
    const loud = still([0.1, 0.9]);
    const longer = still([0.1, 0.2, 0.3, 0.9]);
    // The same bars in the same places, whatever came before: the width's worth, not the recording's.
    expect(quiet.map((b) => b.x)).toEqual(loud.map((b) => b.x));
    expect(longer.map((b) => b.x)).toEqual(loud.map((b) => b.x));
    expect(loud.length).toBe(24);
    // Their heights follow the latest level alone, taller in the middle.
    expect(longer.map((b) => b.h)).toEqual(loud.map((b) => b.h));
    expect(Math.max(...loud.map((b) => b.h))).toBeGreaterThan(Math.max(...quiet.map((b) => b.h)));
    const middle = loud[12]?.h ?? 0;
    expect(middle).toBeGreaterThan(loud[0]?.h ?? 0);
  });
});
