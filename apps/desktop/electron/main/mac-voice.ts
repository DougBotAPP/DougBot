import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { macCommandAudio } from "./mac-command-audio";
import { binDir, isMac } from "./paths";

type Speech = { kind: "partial" | "utterance"; text: string };

// The recognizer can finalize fragments as the speaker pauses. Wait for the
// correction interval and combine adjacent fragments before interpreting them.
export class MacUtterance {
  private settled = "";
  private partial = "";
  private revised = false;
  private since = 0;
  private quietFrames?: number;
  // Count actual samples, including those queued during warmup. A delayed
  // recognition result should not start a second correction interval.
  audio(frame: Buffer) {
    for (let i = 0; i < frame.length; i += 2) {
      if (Math.abs(frame.readInt16LE(i)) > 583) {
        this.quietFrames = 0;
        return;
      }
    }
    if (this.quietFrames !== undefined) this.quietFrames++;
  }
  push(event: unknown, now: number) {
    if (!event || typeof event !== "object") return false;
    const final = "final" in event;
    const raw = final ? event.final : "partial" in event ? event.partial : null;
    if (typeof raw !== "string" || !raw.trim() || raw.length > 2000) return false;
    this.partial = raw.trim();
    if (final) {
      this.settled = [this.settled, this.partial].filter(Boolean).join(" ");
      this.partial = "";
    }
    this.since = now;
    this.revised = true;
    return this.settled.length + this.partial.length <= 2000;
  }
  take(now: number): Speech | undefined {
    if (
      this.settled &&
      !this.partial &&
      (this.quietFrames === undefined ? now - this.since >= 360 : this.quietFrames >= 18)
    ) {
      const text = this.settled;
      this.quietFrames = undefined;
      this.settled = "";
      this.revised = false;
      return { kind: "utterance", text };
    }
    if (!this.revised) return;
    this.revised = false;
    return { kind: "partial", text: [this.settled, this.partial].filter(Boolean).join(" ") };
  }
}

export function startMacVoice(pt: boolean, standalone = false) {
  if (!isMac()) return;
  if (standalone) return macCommandAudio(binDir(), pt ? "pt" : "en");
  const binary = join(binDir(), "mac-desktop-helper");
  if (!existsSync(binary)) return;
  const child = spawn(binary, ["--transcribe", pt ? "pt-BR" : "en-US"], { stdio: ["pipe", "pipe", "ignore"] });
  let closed = false;
  let ready = false;
  let pending = "";
  let resolve!: (value: boolean) => void;
  const started = new Promise<boolean>((done) => {
    resolve = done;
  });
  const words = new MacUtterance();
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    resolve(false);
    child.stdin.destroy();
    child.kill();
  };
  const deadline = setTimeout(close, 3000);
  child.once("error", close);
  child.once("close", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (closed) return;
    pending += chunk;
    if (pending.length > 32768) return close();
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      try {
        const event = JSON.parse(pending.slice(0, newline));
        if (!ready) {
          if (event?.ready !== true) return close();
          ready = true;
          clearTimeout(deadline);
          resolve(true);
        } else if (!words.push(event, performance.now())) return close();
      } catch {
        return close();
      }
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  });
  return {
    started,
    close,
    frame(pcm: unknown) {
      if (
        closed ||
        !ready ||
        typeof pcm !== "string" ||
        pcm.length !== 1280 ||
        !/^[a-zA-Z0-9+/]+$/u.test(pcm) ||
        !child.stdin.write(`${pcm}\n`)
      ) {
        close();
        return null;
      }
      words.audio(Buffer.from(pcm, "base64"));
      return words.take(performance.now()) ?? true;
    },
  };
}
