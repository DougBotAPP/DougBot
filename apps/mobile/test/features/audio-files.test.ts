import { describe, expect, test } from "bun:test";
import { audioPlace, drawnAudio, moveAudio, subscribeAudio } from "../../src/features/files/audio-place";
import { fileInfo } from "../../src/features/files/logic";
import { claimSound, releaseSound } from "../../src/features/voice/one-sound";
import { isOver } from "../../src/features/voice/playback-rules";

const file = (name: string, contentType: string) =>
  fileInfo({
    kind: "file",
    title: name,
    content: { kind: "file", name, contentType, size: 1000 },
  } as Parameters<typeof fileInfo>[0]);

describe("sound files on the phone", () => {
  test("MP3, WAV, M4A and OGG have a player; other sounds stay a file", () => {
    for (const [name, type] of [
      ["jingle.mp3", "audio/mpeg"],
      ["voz.wav", "audio/x-wav"],
      ["trilha.m4a", "audio/x-m4a"],
      ["nota.ogg", "audio/ogg; codecs=opus"],
      ["jingle.mp3", "application/octet-stream"],
    ])
      expect(file(name as string, type as string)).toMatchObject({ view: "audio", type: "audio" });
    expect(file("som.mid", "audio/midi")).toMatchObject({ view: "other", type: "file" });
    // The type wins over the name.
    expect(file("jingle.mp3", "application/pdf").view).toBe("pdf");
  });

  test("one sound at a time: the one before stops, and one that stopped by itself is left alone", () => {
    const log: string[] = [];
    const voice = () => log.push("voice");
    const video = () => log.push("video");
    claimSound(voice);
    claimSound(voice);
    expect(log).toEqual([]);
    claimSound(video);
    expect(log).toEqual(["voice"]);
    releaseSound(voice);
    releaseSound(video);
    claimSound(voice);
    expect(log).toEqual(["voice"]);
    releaseSound(voice);
  });

  test("a long recording plays to its end, a short voice still ends on its last moment", () => {
    // An hour: 99.8 % leaves 7 seconds.
    expect(isOver({ fraction: 0.998, leftSeconds: 7.2, finished: false })).toBe(false);
    expect(isOver({ fraction: 0.9999, leftSeconds: 0.05, finished: false })).toBe(true);
    expect(isOver({ fraction: 0.999, leftSeconds: 0.01, finished: false })).toBe(true);
    expect(isOver({ fraction: 0.5, leftSeconds: 3, finished: true })).toBe(true);
  });

  test("its place is kept exactly and drawn four times a second at most", () => {
    let draws = 0;
    const off = subscribeAudio(() => draws++);
    moveAudio("a", { total: 100 });
    for (let i = 1; i <= 20; i++) moveAudio("a", { at: i / 2000 });
    expect(audioPlace("a").at).toBe(0.01);
    // One second went by in 20 moves.
    expect(draws).toBeLessThanOrEqual(5);
    // What a row draws keeps its identity between draws.
    expect(drawnAudio("a")).toBe(drawnAudio("a"));
    expect(drawnAudio("b")).toBe(drawnAudio("c"));
    moveAudio("a", { ended: true });
    expect(drawnAudio("a")).toMatchObject({ at: 0.01, ended: true, speed: 1 });
    off();
  });
});
