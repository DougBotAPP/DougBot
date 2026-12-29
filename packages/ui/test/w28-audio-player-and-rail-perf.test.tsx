import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Profiler } from "react";
import { AudioPlayer, type AudioPlayerProps } from "../src/components/AudioPlayer";
import { Rail } from "../src/components/MediaRail";

const labels: AudioPlayerProps["labels"] = {
  play: "Tocar",
  pause: "Pausar",
  replay: "Ouvir de novo",
  mute: "Tirar o som",
  unmute: "Ligar o som",
  seek: "Posição do áudio",
  speed: (s) => `Velocidade ${s}×`,
};

const origRaf = globalThis.requestAnimationFrame;
const origCancelRaf = globalThis.cancelAnimationFrame;

let rafId = 0;
let rafQueue = new Map<number, FrameRequestCallback>();

function installManualRaf() {
  rafId = 0;
  rafQueue = new Map();
  const req = (cb: FrameRequestCallback) => {
    const id = ++rafId;
    rafQueue.set(id, cb);
    return id;
  };
  const cancel = (id: number) => {
    rafQueue.delete(id);
  };
  globalThis.requestAnimationFrame = req;
  globalThis.cancelAnimationFrame = cancel;
  window.requestAnimationFrame = req;
  window.cancelAnimationFrame = cancel;
}

function flushRaf(ts = 16) {
  const entries = [...rafQueue.entries()];
  rafQueue.clear();
  for (const [, cb] of entries) cb(ts);
  return entries.length;
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
}

function spyWindowPointerListeners() {
  const tracked = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const origAdd = window.addEventListener.bind(window);
  const origRemove = window.removeEventListener.bind(window);
  const types = new Set(["pointermove", "pointerup", "pointercancel"]);

  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (types.has(type)) {
      let set = tracked.get(type);
      if (!set) {
        set = new Set();
        tracked.set(type, set);
      }
      set.add(listener);
    }
    return origAdd(type, listener, options);
  }) as typeof window.addEventListener;

  window.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (types.has(type)) tracked.get(type)?.delete(listener);
    return origRemove(type, listener, options);
  }) as typeof window.removeEventListener;

  return {
    activeCount: () => [...tracked.values()].reduce((sum, set) => sum + set.size, 0),
    restore: () => {
      window.addEventListener = origAdd;
      window.removeEventListener = origRemove;
    },
  };
}

function mountAudioPlayer(onCommit?: () => void) {
  let drawCalls = 0;
  let rectCalls = 0;
  const fakeCtx = {
    setTransform() {},
    clearRect() {
      drawCalls += 1;
    },
    beginPath() {},
    arc() {},
    roundRect() {},
    rect() {},
    fill() {},
    fillStyle: "",
  };

  const peaks = Array.from({ length: 120 }, (_, i) => ((i * 19) % 100) / 100);
  const rendered = render(
    <Profiler id="audio-perf" onRender={() => onCommit?.()}>
      <AudioPlayer src="/perf.mp3" name="perf.mp3" peaks={peaks} labels={labels} />
    </Profiler>,
  );

  const audio = rendered.container.querySelector("audio") as HTMLAudioElement;
  const canvas = rendered.container.querySelector("canvas") as HTMLCanvasElement;
  Object.defineProperties(canvas, {
    clientWidth: { configurable: true, value: 240 },
    clientHeight: { configurable: true, value: 32 },
  });
  (canvas as unknown as Record<string, unknown>).getContext = () => fakeCtx;
  canvas.getBoundingClientRect = () => {
    rectCalls += 1;
    return { left: 10, top: 0, width: 240, height: 32, right: 250, bottom: 32, x: 10, y: 0, toJSON() {} } as DOMRect;
  };

  const state = { paused: true, ended: false, at: 0, duration: 120 };
  Object.defineProperties(audio, {
    duration: { configurable: true, get: () => state.duration },
    paused: { configurable: true, get: () => state.paused },
    ended: { configurable: true, get: () => state.ended },
    currentTime: {
      configurable: true,
      get: () => state.at,
      set: (v: number) => {
        state.at = v;
        state.ended = false;
      },
    },
  });
  audio.play = async () => {
    state.paused = false;
    fireEvent.play(audio);
  };
  audio.pause = () => {
    if (state.paused) return;
    state.paused = true;
    fireEvent.pause(audio);
  };

  fireEvent.loadedMetadata(audio);
  return {
    ...rendered,
    audio,
    canvas,
    state,
    getDrawCalls: () => drawCalls,
    resetDrawCalls: () => {
      drawCalls = 0;
    },
    getRectCalls: () => rectCalls,
    resetRectCalls: () => {
      rectCalls = 0;
    },
  };
}

beforeEach(() => {
  installManualRaf();
  setDocumentHidden(false);
});

afterEach(() => {
  cleanup();
  setDocumentHidden(false);
  globalThis.requestAnimationFrame = origRaf;
  globalThis.cancelAnimationFrame = origCancelRaf;
  window.requestAnimationFrame = origRaf;
  window.cancelAnimationFrame = origCancelRaf;
});

describe("AudioPlayer performance and cleanup invariants", () => {
  test("caches getBoundingClientRect and coalesces 240 hover pointermove events via rAF", () => {
    let commits = 0;
    const { container, canvas, getRectCalls, resetRectCalls } = mountAudioPlayer(() => {
      commits += 1;
    });

    commits = 0;
    resetRectCalls();

    act(() => {
      fireEvent.pointerEnter(canvas, { clientX: 10, pointerType: "mouse" });
    });
    for (let i = 0; i < 240; i += 1) {
      act(() => {
        fireEvent.pointerMove(canvas, { clientX: 10 + i, pointerType: "mouse" });
      });
      if ((i + 1) % 60 === 0) {
        act(() => {
          flushRaf();
        });
      }
    }

    expect(getRectCalls()).toBe(1);
    expect(commits).toBe(4);
    expect(container.querySelector(".ac-audio__at")).not.toBeNull();

    // Pending hover rAF is cancelled on pointerleave so tooltip never resurfaces after leaving.
    act(() => {
      fireEvent.pointerMove(canvas, { clientX: 130, pointerType: "mouse" });
      fireEvent.pointerLeave(canvas);
      flushRaf();
    });
    expect(container.querySelector(".ac-audio__at")).toBeNull();

    // Re-entering re-measures the cached rect once.
    act(() => {
      fireEvent.pointerEnter(canvas, { clientX: 20, pointerType: "mouse" });
    });
    expect(getRectCalls()).toBe(2);
  });

  test("coalesces 240 drag pointermove events, caches rect, and flushes final position on pointerup", () => {
    let commits = 0;
    const { canvas, state, getRectCalls, resetRectCalls, getDrawCalls, resetDrawCalls } = mountAudioPlayer(() => {
      commits += 1;
    });

    commits = 0;
    resetRectCalls();
    resetDrawCalls();

    act(() => {
      fireEvent.pointerDown(canvas, { button: 0, clientX: 10, pointerType: "mouse" });
    });
    for (let i = 0; i < 240; i += 1) {
      act(() => {
        window.dispatchEvent(new MouseEvent("pointermove", { clientX: 10 + i }));
      });
      if ((i + 1) % 60 === 0) {
        act(() => {
          flushRaf();
        });
      }
    }
    // Emit one extra move right before pointerup without flushing rAF: pointerup must commit it.
    act(() => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 130 }));
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 130 }));
    });

    expect(getRectCalls()).toBe(1);
    expect(getDrawCalls()).toBeLessThanOrEqual(6);
    expect(commits).toBeLessThanOrEqual(8);
    expect(state.at).toBeCloseTo(60, 1);
  });

  test("skips redundant timeupdate redraws while playing, skips sub-pixel repaints, and pauses when hidden", () => {
    const { audio, state, getDrawCalls, resetDrawCalls } = mountAudioPlayer();
    state.duration = 600;
    act(() => {
      fireEvent.durationChange(audio);
      state.paused = false;
      state.at = 10;
      fireEvent.play(audio);
    });
    // Establish initial painted position on first frame.
    act(() => {
      flushRaf();
    });
    resetDrawCalls();

    // While playing, onTimeUpdate updates clock state without redundantly invoking drawVoiceWave.
    act(() => {
      for (let i = 0; i < 15; i += 1) {
        state.at = 10 + i * 0.1;
        fireEvent.timeUpdate(audio);
      }
    });
    expect(getDrawCalls()).toBe(0);
    expect(document.querySelector(".ac-audio__time")?.textContent).toBe("0:11 / 10:00");

    // 60 frames advancing 1s on a 600s track (< 0.5px on a 240px canvas) should not repaint 60 times.
    state.at = 10;
    act(() => {
      for (let f = 0; f < 60; f += 1) {
        state.at += 1 / 60;
        flushRaf();
      }
    });
    expect(getDrawCalls()).toBeLessThanOrEqual(1);

    // Meaningful jump triggers exactly one repaint.
    resetDrawCalls();
    state.at = 40;
    act(() => {
      flushRaf();
    });
    expect(getDrawCalls()).toBe(1);

    // Background tab pauses rAF and skips all canvas redraws.
    resetDrawCalls();
    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(rafQueue.size).toBe(0);
    act(() => {
      for (let f = 0; f < 30; f += 1) {
        state.at += 1;
        flushRaf();
        fireEvent.timeUpdate(audio);
      }
    });
    expect(getDrawCalls()).toBe(0);

    // Returning to foreground immediately repaints once and restarts rAF.
    setDocumentHidden(false);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(getDrawCalls()).toBe(1);
    expect(rafQueue.size).toBe(1);
  });

  test("removes all window drag listeners when unmounted mid-drag", () => {
    const spy = spyWindowPointerListeners();
    try {
      const { canvas, unmount } = mountAudioPlayer();
      act(() => {
        fireEvent.pointerDown(canvas, { button: 0, clientX: 50, pointerType: "mouse" });
      });
      expect(spy.activeCount()).toBe(3);

      unmount();
      expect(spy.activeCount()).toBe(0);

      expect(() => {
        window.dispatchEvent(new MouseEvent("pointermove", { clientX: 100 }));
        window.dispatchEvent(new MouseEvent("pointerup", { clientX: 100 }));
      }).not.toThrow();
    } finally {
      spy.restore();
    }
  });
});

describe("MediaRail performance and cleanup invariants", () => {
  test("caches getBoundingClientRect and coalesces 240 hover and drag pointermove events via rAF", () => {
    let commits = 0;
    let rectCalls = 0;
    const changes: Array<[number, boolean]> = [];

    const { container } = render(
      <Profiler
        id="rail-perf"
        onRender={() => {
          commits += 1;
        }}
      >
        <Rail
          value={0.25}
          buffered={0.5}
          label="Linha do tempo"
          valueText="0:30"
          max={120}
          now={30}
          onChange={(v, final) => changes.push([v, final])}
          onStep={() => {}}
          tip={(at) => `${Math.round(at * 120)}s`}
        />
      </Profiler>,
    );

    const rail = container.querySelector('[role="slider"]') as HTMLDivElement;
    rail.getBoundingClientRect = () => {
      rectCalls += 1;
      return { left: 10, top: 0, width: 240, height: 12, right: 250, bottom: 12, x: 10, y: 0, toJSON() {} } as DOMRect;
    };

    // Hover: 240 pointermove events across 4 frames.
    commits = 0;
    rectCalls = 0;
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 10, pointerType: "mouse" });
    });
    for (let i = 0; i < 240; i += 1) {
      act(() => {
        fireEvent.pointerMove(rail, { clientX: 10 + i, pointerType: "mouse" });
      });
      if ((i + 1) % 60 === 0) {
        act(() => {
          flushRaf();
        });
      }
    }
    expect(rectCalls).toBe(1);
    expect(commits).toBe(4);
    expect(container.querySelector(".ac-video__tip")).not.toBeNull();

    // Sub-pixel jitter (< 0.5px) across frames triggers 0 React commits.
    commits = 0;
    for (let f = 0; f < 10; f += 1) {
      act(() => {
        fireEvent.pointerMove(rail, { clientX: 249 + f * 0.02, pointerType: "mouse" });
        flushRaf();
      });
    }
    expect(commits).toBe(0);

    // Leaving cancels pending hover rAF and invalidates rect cache.
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 100, pointerType: "mouse" });
      fireEvent.pointerLeave(rail);
      flushRaf();
    });
    expect(container.querySelector(".ac-video__tip")).toBeNull();

    // Drag: 240 pointermove events across 4 frames.
    commits = 0;
    rectCalls = 0;
    changes.length = 0;
    act(() => {
      fireEvent.pointerDown(rail, { button: 0, clientX: 10, pointerType: "mouse" });
    });
    for (let i = 0; i < 240; i += 1) {
      act(() => {
        window.dispatchEvent(new MouseEvent("pointermove", { clientX: 10 + i }));
      });
      if ((i + 1) % 60 === 0) {
        act(() => {
          flushRaf();
        });
      }
    }
    act(() => {
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 130 }));
    });

    expect(rectCalls).toBe(1);
    expect(changes.length).toBeLessThanOrEqual(6);
    expect(changes[0]).toEqual([0, false]);
    expect(changes[changes.length - 1]).toEqual([0.5, true]);
  });

  test("skips hover re-renders when tip is omitted (volume slider)", () => {
    let commits = 0;
    const { container } = render(
      <Profiler
        id="rail-no-tip"
        onRender={() => {
          commits += 1;
        }}
      >
        <Rail value={0.5} label="Volume" valueText="50%" max={100} now={50} onChange={() => {}} onStep={() => {}} />
      </Profiler>,
    );

    const rail = container.querySelector('[role="slider"]') as HTMLDivElement;
    commits = 0;
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: 10, pointerType: "mouse" });
      for (let i = 0; i < 60; i += 1) {
        fireEvent.pointerMove(rail, { clientX: 10 + i, pointerType: "mouse" });
      }
      flushRaf();
    });
    expect(commits).toBe(0);
  });

  test("removes all window drag listeners when unmounted mid-drag", () => {
    const spy = spyWindowPointerListeners();
    try {
      let changesAfterUnmount = 0;
      let unmounted = false;
      const { container, unmount } = render(
        <Rail
          value={0.1}
          label="Linha do tempo"
          valueText="0:10"
          max={100}
          now={10}
          onChange={() => {
            if (unmounted) changesAfterUnmount += 1;
          }}
          onStep={() => {}}
          tip={(at) => `${Math.round(at * 100)}s`}
        />,
      );
      const rail = container.querySelector('[role="slider"]') as HTMLDivElement;
      rail.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 200, height: 12, right: 200, bottom: 12, x: 0, y: 0, toJSON() {} }) as DOMRect;

      act(() => {
        fireEvent.pointerDown(rail, { button: 0, clientX: 40, pointerType: "mouse" });
      });
      expect(spy.activeCount()).toBe(3);

      unmounted = true;
      unmount();
      expect(spy.activeCount()).toBe(0);

      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 120 }));
      flushRaf();
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 120 }));
      expect(changesAfterUnmount).toBe(0);
    } finally {
      spy.restore();
    }
  });
});
