import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// 24 kHz mono s16le, one 20 ms packet per message. Keep a little audio before
// the first vowel. Never turn a truncated or overlong sentence into a command.
export class CommandAudio {
  private frames: Buffer[] = [];
  private quiet = 0;
  private voiced = 0;
  private overflow = false;

  push(frame: Buffer) {
    let power = 0;
    for (let i = 0; i < 960; i += 2) power += frame.readInt16LE(i) ** 2;
    if (power > 480 * 240 ** 2) {
      this.voiced++;
      this.quiet = 0;
    } else this.quiet++;
    if (this.frames.length >= 600) this.overflow = true;
    if (!this.overflow) this.frames.push(frame);
    if (!this.voiced && this.frames.length > 10) this.frames.shift();
    if (this.quiet < 18 || !this.voiced) return;
    const audio = !this.overflow && this.voiced >= 10 ? Buffer.concat(this.frames) : undefined;
    this.frames = [];
    this.quiet = this.voiced = 0;
    this.overflow = false;
    return audio;
  }
}

function wav(data: Buffer) {
  const header = Buffer.from(
    "524946460000000057415645666d74201000000001000100c05d000080bb0000020010006461746100000000",
    "hex",
  );
  header.writeUInt32LE(data.length + 36, 4);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// This path is independent of Apple's installed language assets. No socket,
// temporary recording or command line containing the person's words.
export function macCommandAudio(dir: string, language: "pt" | "en") {
  const program = join(dir, "doug-whisper");
  const model = join(dir, "command-model.bin");
  if (!existsSync(program) || !existsSync(model)) return;
  const audio = new CommandAudio();
  let active: ReturnType<typeof spawn> | undefined;
  let closed = false;
  let result: { kind: "utterance"; text: string } | undefined;
  const close = () => {
    closed = true;
    active?.kill();
    active = undefined;
    result = undefined;
  };
  function recognize(samples: Buffer) {
    const child = spawn(
      program,
      [
        "-m",
        model,
        "-l",
        language,
        "-np",
        "-nt",
        "-nf",
        "-bs",
        "3",
        "-ac",
        samples.length > 48000 * 7 ? "0" : "384",
        "-otxt",
        "-of",
        "-",
        "-f",
        "-",
      ],
      { stdio: ["pipe", "pipe", "ignore"], timeout: 12000 },
    );
    active = child;
    let text = "";
    child.once("error", close);
    child.stdin.once("error", close);
    child.stdout.once("error", close);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      text += chunk;
      if (text.length > 2000) close();
    });
    child.once("close", (code) => {
      if (closed || active !== child) return;
      active = undefined;
      if (code !== 0) return close();
      if (text.trim()) result = { kind: "utterance", text: text.trim() };
    });
    child.stdin.end(wav(samples));
  }
  return {
    started: Promise.resolve(true),
    close,
    frame(pcm: unknown) {
      if (closed || typeof pcm !== "string" || !/^[a-zA-Z0-9+/]{1280}$/u.test(pcm)) return null;
      const samples = audio.push(Buffer.from(pcm, "base64"));
      if (samples) {
        if (active) {
          close();
          return null;
        }
        recognize(samples);
      }
      const next = result;
      result = undefined;
      return next ?? true;
    },
  };
}
