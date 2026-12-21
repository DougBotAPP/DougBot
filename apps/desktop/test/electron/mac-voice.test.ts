import { expect, test } from "bun:test";
import { CommandAudio } from "../../electron/main/mac-command-audio";
import { MacUtterance } from "../../electron/main/mac-voice";

test("Mac input never acts on partials and preserves the 360 ms correction interval", () => {
  const text = new MacUtterance();
  text.push({ partial: "Abra" }, 0);
  expect(text.take(500)).toEqual({ kind: "partial", text: "Abra" });
  expect(text.take(600)).toBeUndefined();
  text.push({ final: "Abra o Mail." }, 610);
  expect(text.take(969)?.kind).toBe("partial");
  text.push({ partial: "Não" }, 969);
  expect(text.take(1500)?.kind).toBe("partial");
  text.push({ final: "Não, abra o Calendário." }, 1600);
  expect(text.take(1960)).toEqual({ kind: "utterance", text: "Abra o Mail. Não, abra o Calendário." });
  expect(text.take(2200)).toBeUndefined();
  text.push({ final: "Qual é a primeira reunião?" }, 2300);
  expect(text.take(2660)?.text).toBe("Qual é a primeira reunião?");
  expect(text.push({ final: "" }, 2900)).toBe(false);
  expect(text.push({ partial: "a".repeat(2001) }, 3000)).toBe(false);
});

test("a late final uses silence already heard, but speech during the wait restarts it", () => {
  const text = new MacUtterance();
  const voice = Buffer.alloc(960, 8);
  const silence = Buffer.alloc(960);
  text.audio(voice);
  for (let i = 0; i < 17; i++) text.audio(silence);
  text.push({ final: "Abra o Mail" }, 340);
  expect(text.take(340)?.kind).toBe("partial");
  text.audio(voice);
  expect(text.take(800)).toBeUndefined();
  for (let i = 0; i < 18; i++) text.audio(silence);
  text.push({ final: "Não, abra o Safari" }, 900);
  expect(text.take(900)).toEqual({ kind: "utterance", text: "Abra o Mail Não, abra o Safari" });
  expect(text.take(1300)).toBeUndefined();
});

test("low background noise does not restart the correction window while waiting on dictation", () => {
  const text = new MacUtterance();
  const noise = Buffer.alloc(960);
  noise.writeInt16LE(-503, 0);
  text.audio(Buffer.alloc(960, 8));
  for (let i = 0; i < 18; i++) text.audio(noise);
  text.push({ final: "Abra o Mail." }, 420);
  expect(text.take(420)?.kind).toBe("utterance");
  noise.writeInt16LE(-584, 0);
  text.audio(noise);
  text.push({ final: "Abra o Safari." }, 500);
  expect(text.take(1000)?.kind).toBe("partial");
});

test("offline Mac capture waits for 360 ms, joins corrections and discards long or isolated noises", () => {
  const capture = new CommandAudio();
  const packet = Buffer.alloc(960, 8);
  const silent = Buffer.alloc(960);
  const repeat = (frame: Buffer, n: number) => {
    for (let i = 0; i < n; i++) expect(capture.push(frame)).toBeUndefined();
  };
  repeat(packet, 1);
  repeat(silent, 25);
  repeat(packet, 20);
  repeat(silent, 17);
  repeat(packet, 13);
  repeat(silent, 17);
  expect(capture.push(silent)?.length).toBe(960 * (7 + 20 + 17 + 13 + 18));
  repeat(packet, 601);
  repeat(silent, 20);
  repeat(packet, 20);
  repeat(silent, 17);
  expect(capture.push(silent)).toBeTruthy();
});
