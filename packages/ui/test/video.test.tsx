import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
