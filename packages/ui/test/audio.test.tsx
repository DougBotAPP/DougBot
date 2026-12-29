import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AudioPlayer, type AudioPlayerProps } from "../src/components/AudioPlayer";
import { claimPlayback, stopPlayback } from "../src/components/media-playback";

afterEach(() => cleanup());

const labels: AudioPlayerProps["labels"] = {
  play: "Tocar",
  pause: "Pausar",
  replay: "Ouvir de novo",
  mute: "Tirar o som",
  unmute: "Ligar o som",
  seek: "Posição do áudio",
  speed: (s) => `Velocidade ${s}×`,
};

/** The player with a `<audio>` that plays and pauses as a browser's does, 125 s long. */
const player = (props: Partial<AudioPlayerProps> = {}) => {
  render(<AudioPlayer src="/f?version=2" name="jingle.mp3" labels={labels} {...props} />);
  const audio = document.querySelector("audio") as HTMLAudioElement;
  const state = { paused: true, ended: false, at: 0 };
  Object.defineProperties(audio, {
    duration: { configurable: true, value: 125 },
    paused: { configurable: true, get: () => state.paused },
    ended: { configurable: true, get: () => state.ended },
    currentTime: {
      configurable: true,
      get: () => state.at,
      set: (at: number) => {
        state.at = at;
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
  return { audio, state };
};
const time = () => document.querySelector(".ac-audio__time")?.textContent;

describe("AudioPlayer", () => {
  test("its length loads with it, the sound only when it plays; play, pause and where it is", () => {
    const { audio, state } = player();
    expect([audio.getAttribute("src"), audio.getAttribute("preload")]).toEqual(["/f?version=2", "metadata"]);
    expect(time()).toBe("0:00");
    fireEvent.loadedMetadata(audio);
    expect(time()).toBe("0:00 / 2:05");
    fireEvent.click(screen.getByRole("button", { name: "Tocar: jingle.mp3" }));
    state.at = 61;
    fireEvent.timeUpdate(audio);
    expect(time()).toBe("1:01 / 2:05");
    fireEvent.click(screen.getByRole("button", { name: "Pausar: jingle.mp3" }));
    expect(screen.getByRole("button", { name: "Tocar: jingle.mp3" })).toBeTruthy();
  });

  test("the timeline moves with the arrows, within the sound", () => {
    const { audio, state } = player();
    const rail = screen.getByRole("slider", { name: "Posição do áudio" });
    // Nowhere to go before its length is known.
    fireEvent.keyDown(rail, { key: "ArrowRight" });
    expect(state.at).toBe(0);
    fireEvent.loadedMetadata(audio);
    fireEvent.keyDown(rail, { key: "ArrowLeft" });
    expect(state.at).toBe(0);
    fireEvent.keyDown(rail, { key: "ArrowRight" });
    expect([state.at, rail.getAttribute("aria-valuetext")]).toEqual([5, "0:05"]);
  });

  test("ended: it offers to play again, until moved back", () => {
    const { audio, state } = player();
    fireEvent.loadedMetadata(audio);
    fireEvent.click(screen.getByRole("button", { name: "Tocar: jingle.mp3" }));
    state.ended = true;
    state.paused = true;
    state.at = 125;
    fireEvent.pause(audio);
    fireEvent.ended(audio);
    expect(screen.getByRole("button", { name: "Ouvir de novo: jingle.mp3" })).toBeTruthy();
    fireEvent.timeUpdate(audio);
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowLeft" });
    expect(screen.getByRole("button", { name: "Tocar: jingle.mp3" })).toBeTruthy();
  });

  test("one thing plays at a time: it stops what played, and what plays next stops it", () => {
    const { state } = player();
    let stopped = 0;
    claimPlayback(() => stopped++);
    fireEvent.click(screen.getByRole("button", { name: "Tocar: jingle.mp3" }));
    expect([stopped, state.paused]).toEqual([1, false]);
    claimPlayback(() => undefined);
    expect(state.paused).toBe(true);
    stopPlayback();
  });

  test("opened: the wave, the times at its ends, and speed, play and sound in the middle", () => {
    const { audio } = player({ variant: "viewer", children: "nunca aqui" });
    fireEvent.loadedMetadata(audio);
    expect([...document.querySelectorAll(".ac-audio__time")].map((el) => el.textContent)).toEqual(["0:00", "2:05"]);
    expect([...document.querySelectorAll(".ac-audio__keys button")].map((el) => el.getAttribute("aria-label"))).toEqual(
      ["Velocidade 1×", "Tocar: jingle.mp3", "Tirar o som"],
    );
    fireEvent.keyDown(screen.getByRole("slider"), { key: " " });
    expect(audio.paused).toBe(false);
    audio.muted = true;
    fireEvent.volumeChange(audio);
    expect(screen.getByRole("button", { name: "Ligar o som" })).toBeTruthy();
  });

  test("gone from the page, it stops", () => {
    const { state } = player();
    fireEvent.click(screen.getByRole("button", { name: "Tocar: jingle.mp3" }));
    cleanup();
    expect(state.paused).toBe(true);
  });

  test("the speed, and a sound that can't play here says so to the caller", () => {
    let failed = 0;
    const { audio } = player({ onFailed: () => failed++ });
    fireEvent.click(screen.getByRole("button", { name: "Velocidade 1×" }));
    expect([audio.playbackRate, audio.defaultPlaybackRate]).toEqual([1.5, 1.5]);
    fireEvent.error(audio);
    expect(failed).toBe(1);
  });
});
