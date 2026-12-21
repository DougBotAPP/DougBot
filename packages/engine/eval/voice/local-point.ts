/**
 * Replay mono PCM16 24 kHz samples at microphone speed against the bundled speech service.
 * Usage: bun packages/engine/eval/voice/local-point.ts <folder> with LOCAL_SPEECH_URL configured.
 * "at" marks local review, "quietAt" the earliest end of the audio guard. Neither includes
 * authorization, a provider call or desktop movement. "cancelledAt" marks resumed speech.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPointRecognizer } from "@dougbot/adapters";
import { pointSpeech } from "../../src/desktop/point-speech";
import { ambiguousDesktopAction, declinedDesktopAction, localDesktopCommand } from "../../src/desktop/spoken-control";
import { microphoneFrame, microphoneSample } from "./microphone";

const dir = process.argv[2];
const url = process.env.LOCAL_SPEECH_URL;
if (!dir || !url) throw new Error("Provide an audio directory and LOCAL_SPEECH_URL");
const recognize = createPointRecognizer(url, process.env.LOCAL_SPEECH_API_KEY);
const frame = microphoneFrame(process.env.FRAME_MS ?? "20");
const focus = process.env.FOCUS_APP ?? "Agenda";
const files = readdirSync(dir)
  .filter((file) => file.endsWith(".pcm"))
  .sort();
if (!files.length) throw new Error("No PCM files");
for (const file of files) {
  const sample = microphoneSample(readFileSync(join(dir, file)), frame);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started - sample.endMs);
  const jobs: { start: number; done?: number }[] = [];
  type Decision = { at: number; result: string; quietAt?: number; cancelledAt?: number };
  const decisions: Decision[] = [];
  const detector = pointSpeech(
    "local-eval",
    async (...args) => {
      const job: (typeof jobs)[number] = { start: elapsed() };
      jobs.push(job);
      const text = await recognize(...args);
      job.done = elapsed();
      return text;
    },
    (text) => {
      const point = localDesktopCommand(text, focus);
      const veto = declinedDesktopAction(text) || ambiguousDesktopAction(text);
      const decision: Decision = { at: elapsed(), result: point ? point.do : veto ? "veto" : "fallback" };
      decisions.push(decision);
      if (!point) return;
      // Register after submit returns, once the detector has installed the guard.
      queueMicrotask(() =>
        detector.whenQuiet(() => {
          decision.quietAt = elapsed();
        }),
      );
      return () => {
        decision.cancelledAt = elapsed();
      };
    },
  );
  detector.listen();
  for (let i = 0; i < sample.frames + Math.ceil(1000 / frame.ms); i++) {
    await Bun.sleep(Math.max(0, started + (i + 1) * frame.ms - performance.now()));
    detector.push(i < sample.frames ? sample.read(i) : Buffer.alloc(frame.bytes));
  }
  detector.reset();
  console.log(JSON.stringify({ file, jobs, decisions }));
  if (
    decisions.some((d) => ["point", "click", "scroll", "open"].includes(d.result) && d.at < 0) ||
    decisions.length > 1
  )
    process.exitCode = 1;
}
