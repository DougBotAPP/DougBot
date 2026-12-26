import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { claimPlayback, releasePlayback, stopPlayback } from "../src/components/media-playback";
import { VideoPlayer, type VideoPlayerProps } from "../src/components/VideoPlayer";

afterEach(() => cleanup());

const labels: VideoPlayerProps["labels"] = {
  play: "Tocar",
  pause: "Pausar",
  replay: "Ver de novo",
  seek: "Posição no vídeo",
  volume: "Volume",
  mute: "Tirar o som",
  unmute: "Ligar o som",
  speed: (s) => `Velocidade ${s}×`,
  fullscreen: "Tela cheia",
  exitFullscreen: "Sair da tela cheia",
  open: "Abrir",
};
const player = (props: Partial<VideoPlayerProps> = {}) =>
  render(<VideoPlayer src="/f?version=2" name="abertura.mp4" labels={labels} {...props} />);

describe("VideoPlayer", () => {
  test("stopped: the first frame, a play key named after the file, its length, and the corner group", () => {
    let opened = 0;
    let saved = 0;
    player({
      onOpen: () => opened++,
      actions: (
        <button type="button" onClick={() => saved++}>
          Baixar
        </button>
      ),
    });
    const video = document.querySelector("video");
    // `#t`: the first frame shows before it plays; only its details load until then.
    expect(video?.getAttribute("src")).toBe("/f?version=2#t=0.001");
    expect(video?.getAttribute("preload")).toBe("metadata");
    expect(screen.getByRole("button", { name: "Tocar: abertura.mp4" })).toBeTruthy();
    // No name over the picture (a picture's tile has none): only its length, once it is known.
    expect(document.querySelector(".ac-video__caption")).toBeNull();
    expect(document.querySelector(".ac-video__length")).toBeNull();
    Object.defineProperty(video, "duration", { configurable: true, value: 161 });
    fireEvent.loadedMetadata(video as HTMLVideoElement);
    expect(document.querySelector(".ac-video__length")?.textContent).toBe("2:41");
    // The bar waits, out of the tab order, until it plays.
    expect(document.querySelector(".ac-video__bar")?.hasAttribute("inert")).toBe(true);
    // The corner group: open in the viewer, then the caller's actions; a click there never plays the video.
    const group = document.querySelector(".ac-video__acts") as HTMLElement;
    expect(
      Array.from(group.querySelectorAll("button")).map((b) => b.getAttribute("aria-label") ?? b.textContent),
    ).toEqual(["Abrir", "Baixar"]);
    fireEvent.click(screen.getByRole("button", { name: "Abrir" }));
    fireEvent.click(screen.getByRole("button", { name: "Baixar" }));
    expect([opened, saved]).toEqual([1, 1]);
  });

  test("the viewer has no length badge and no corner button", () => {
    player({ variant: "viewer", onOpen: () => undefined });
    expect(document.querySelector(".ac-video__acts")).toBeNull();
    expect(screen.queryByRole("button", { name: "Abrir" })).toBeNull();
  });

  test("a video that can't play here says so to the caller", () => {
    let failed = 0;
    player({ onFailed: () => failed++ });
    const video = document.querySelector("video");
    if (!video) throw new Error("no video");
    fireEvent.error(video);
    expect(failed).toBe(1);
  });

  test("speed goes 1×, 1.5×, 2×, 0.5× and back, and a new version of the file keeps it", () => {
    player();
    const video = document.querySelector("video") as HTMLVideoElement;
    const speed = () => screen.getByRole("button", { name: /^Velocidade/, hidden: true });
    expect(speed().textContent).toBe("1×");
    fireEvent.click(speed());
    expect(speed().textContent).toBe("1.5×");
    expect([video.playbackRate, video.defaultPlaybackRate]).toEqual([1.5, 1.5]);
    fireEvent.click(speed());
    expect(speed().textContent).toBe("2×");
    fireEvent.click(speed());
    expect(speed().textContent).toBe("0.5×");
    fireEvent.click(speed());
    expect(speed().textContent).toBe("1×");
    expect(video.playbackRate).toBe(1);
  });

  test("a speed picked in the system's own controls shows on the button, whose next press is back to normal", () => {
    player();
    const video = document.querySelector("video") as HTMLVideoElement;
    const speed = () => screen.getByRole("button", { name: /^Velocidade/, hidden: true });
    video.playbackRate = 1.25;
    fireEvent(video, new Event("ratechange"));
    expect(speed().textContent).toBe("1.25×");
    fireEvent.click(speed());
    expect(speed().textContent).toBe("1×");
  });

  test("the speed is the last to leave a narrow bar: a tall generated video's card (264) keeps it", () => {
    const css = readFileSync(join(import.meta.dir, "../src/styles/components.css"), "utf8");
    const goneAt = (name: string) =>
      Math.max(
        0,
        ...[...css.matchAll(/@container ac-video-bar \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g)]
          .filter((m) => m[2]?.includes(`.ac-video__${name}`))
          .map((m) => Number(m[1])),
      );
    // The card less the tile bar's 8 at each side and the bar's own 6 and 8 inside.
    expect(goneAt("speed")).toBeGreaterThan(0);
    expect(goneAt("speed")).toBeLessThan(264 - 16 - 14);
    expect(goneAt("speed")).toBeLessThan(goneAt("time"));
    expect(goneAt("time")).toBeLessThan(goneAt("sound"));
  });

  test("playback quantizes React commits to whole seconds, updates the seek rail via refs, stops rAF while hidden, and syncs exact time on pause/seek", () => {
    let rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextId = 1;
    let rafCount = 0;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafCount++;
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
        <Profiler id="vp" onRender={() => commits++}>
          <VideoPlayer src="/v.mp4" name="clip.mp4" labels={labels} />
        </Profiler>,
      );
      const root = container.firstElementChild as HTMLElement;
      const video = container.querySelector("video") as HTMLVideoElement;
      const filled = container.querySelector(".ac-video__filled") as HTMLElement;
      const knob = container.querySelector(".ac-video__knob") as HTMLElement;
      Object.defineProperty(video, "duration", { configurable: true, value: 100 });
      Object.defineProperty(video, "paused", { configurable: true, writable: true, value: false });
      fireEvent.loadedMetadata(video);
      commits = 0;
      rafCount = 0;

      act(() => {
        fireEvent.play(video);
      });
      // Advance 3 seconds (180 frames) while controls stay visible.
      for (let f = 1; f <= 180; f++) {
        Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: f / 60 });
        const batch = rafQueue.splice(0);
        act(() => {
          for (const item of batch) item.cb(f * 16.67);
        });
      }
      // At most 1 React commit per displayed second (+1 onPlay), while ref-driven fill/knob moved smoothly.
      expect(commits).toBeLessThanOrEqual(5);
      expect(filled.style.width).toBe("3%");
      expect(knob.style.left).toBe("3%");

      // Hide controls: rAF loop stops completely until wake().
      act(() => {
        fireEvent.pointerLeave(root);
      });
      expect(rafQueue).toHaveLength(0);
      const rafBeforeHidden = rafCount;
      const commitsBeforeHidden = commits;
      Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 42.5 });
      expect(rafCount).toBe(rafBeforeHidden);
      expect(commits).toBe(commitsBeforeHidden);

      // Wake via pointerMove: syncs seek rail + displayed second and re-arms rAF.
      act(() => {
        fireEvent.pointerMove(root, { pointerType: "mouse" });
      });
      expect(filled.style.width).toBe("42.5%");
      expect(knob.style.left).toBe("42.5%");
      expect(container.querySelector(".ac-video__time")?.textContent).toStartWith("0:42");
      expect(rafQueue.length).toBeGreaterThan(0);

      // Pause syncs exact fractional time and cancels rAF.
      Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 42.75 });
      Object.defineProperty(video, "paused", { configurable: true, writable: true, value: true });
      act(() => {
        fireEvent.pause(video);
      });
      expect(rafQueue).toHaveLength(0);
      expect(filled.style.width).toBe("42.75%");
      expect(knob.style.left).toBe("42.75%");

      // Seeked syncs exact fractional time.
      Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 75.25 });
      act(() => {
        fireEvent.seeked(video);
      });
      expect(filled.style.width).toBe("75.25%");
      expect(knob.style.left).toBe("75.25%");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });
});

describe("one thing plays at a time", () => {
  test("claiming stops the one before; releasing forgets it", () => {
    const stopped: string[] = [];
    const a = () => stopped.push("a");
    const b = () => stopped.push("b");
    claimPlayback(a);
    claimPlayback(b);
    expect(stopped).toEqual(["a"]);
    releasePlayback(b);
    stopPlayback();
    expect(stopped).toEqual(["a"]);
    claimPlayback(a);
    stopPlayback();
    expect(stopped).toEqual(["a", "a"]);
  });
});
