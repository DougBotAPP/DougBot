import { HOUSE_VOICE_SAMPLE_RATE } from "@dougbot/providers/live-voice";

export type PointRecognizer = (orgId: string, pcm: Uint8Array, signal: AbortSignal) => Promise<string>;

const frameBytes = (HOUSE_VOICE_SAMPLE_RATE / 50) * 2;
const maxFrames = 8 * 50;
const prepareAt = 6;
const earlyPrepareAt = 4;
const finishAt = 18;
// Quiet consonants and breaths inside a phrase can fall below the onset threshold.
// Only a sustained lower noise floor qualifies for the shorter pause.
const reviewAt = 12;
const qualifiedReviewAt = 10;
// A trailing control type or closing phrase gives the reviewer more time.
// The caller still parses the whole request and checks the pinned app.
const qualifiedEnding = / (?:sem clicar|without clicking|\S+ button|\S+,? por favor)[.!]?$/iu;
const silentTail = 8;
const separateAt = 45; // Match the provider's 900 ms boundary before accepting a second command.

function level(frame: Buffer) {
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < frameBytes; i += 2) {
    const sample = frame.readInt16LE(i);
    sum += sample ** 2;
    peak = Math.max(peak, Math.abs(sample));
  }
  return { power: sum / (frameBytes / 2), peak };
}

/**
 * The local recognizer can finish a point during the voice provider's own pause. A pinned call can open
 * a local turn even when the provider is behind. A new sound revokes even an already prepared result.
 * Silence is counted in received samples, so a dropped network connection cannot finish a command.
 */
export function pointSpeech(
  orgId: string,
  recognize: PointRecognizer,
  submit: (words: string) => undefined | (() => void),
  canPrepareClick?: (words: string) => boolean,
) {
  let frames: Buffer[] = [];
  let tail = Buffer.alloc(0);
  let voiced = 0;
  let quiet = 0;
  let guardQuiet = 0;
  let silent = 0;
  let previousPower = 0;
  let lastVoicedPower = 0;
  let falling = 0;
  let active = false;
  let primed = false;
  let continuous = false;
  let gap = 0;
  let exhausted = false;
  let interrupt: (() => void) | undefined;
  let hold = 0;
  let ready: (() => void) | undefined;
  let attempts = 0;
  let candidate: { controller: AbortController; words?: string } | undefined;

  function discard() {
    candidate?.controller.abort();
    candidate = undefined;
  }

  function reset() {
    if (hold) interrupt?.();
    hold = 0;
    ready = undefined;
    discard();
    frames = [];
    tail = Buffer.alloc(0);
    voiced = quiet = guardQuiet = silent = previousPower = attempts = 0;
    lastVoicedPower = falling = 0;
    active = primed = exhausted = continuous = false;
    gap = 0;
    interrupt = undefined;
  }

  function commit() {
    if (!active || !candidate?.words) return;
    const words = candidate.words;
    // A named navigation button can be looked up while listening for a correction.
    // The trigger still has to pass whenQuiet before it can arm an automatic click.
    if (guardQuiet < finishAt && /\b(?:clique|clica|click|open|abr[ae]|rol[ae]|scroll)\b/iu.test(words)) {
      if (guardQuiet < earlyPrepareAt || silent < 2 || !canPrepareClick?.(words)) return;
    } else if (quiet < finishAt) {
      if (silent < silentTail || quiet < qualifiedReviewAt) return;
      if (quiet < reviewAt && !qualifiedEnding.test(words)) return;
    }
    const listen = continuous;
    const remaining = Math.max(0, separateAt - quiet);
    const guard = Math.max(0, finishAt - guardQuiet);
    // Inference can finish between packets, even between the two bytes of a PCM sample.
    // The unfinished frame belongs to the continuation, including a possible correction.
    const lastPower = previousPower;
    const carry = tail;
    reset();
    tail = carry;
    if (listen) {
      continuous = active = true;
      gap = remaining;
    }
    interrupt = submit(words);
    if (interrupt) {
      hold = guard;
      previousPower = lastPower;
    }
  }

  function prepare(fading = false) {
    if ((!active && !primed) || exhausted || candidate || attempts >= 3 || voiced < 8) return;
    // Speculate once on a falling tail. This changes only inference timing, never
    // the audio sent to the recognizer or the pause required before dispatch.
    if (!(fading && attempts === 0) && quiet < prepareAt && (quiet < earlyPrepareAt || !silent || attempts === 2))
      return;
    attempts++;
    const input = frames.slice(0, frames.length - quiet);
    // Keep the acoustic tail constant even when recognition overlaps the last part of the pause.
    input.push(Buffer.alloc(10 * frameBytes));
    const job = { controller: new AbortController() };
    candidate = job;
    void recognize(orgId, Buffer.concat(input), job.controller.signal)
      .then((words) => {
        if (candidate !== job) return;
        candidate.words = words.trim();
        commit();
      })
      .catch(() => {
        // Qwen is still listening. A slow, busy or absent local service never delays it.
      });
  }

  function frame(data: Buffer) {
    const { power, peak } = level(data);
    // Keep the recognizer on its energy clock, but never count a frame
    // containing a short audible peak toward the 360 ms before motion.
    const audible = peak >= 500;
    const loud = power > 300 ** 2;
    // Keep detecting quiet onsets after review begins, including the final
    // frame before release. A correction can start below the speech threshold.
    const rising = power > Math.max(1, previousPower) * 16;
    if (interrupt && (loud || (hold && (audible || rising || power > 70 ** 2)))) {
      hold = 0;
      ready = undefined;
      interrupt();
      interrupt = undefined;
    }
    if (hold) {
      previousPower = power;
      hold--;
    }
    if (gap || exhausted) {
      // Do not turn the suffix of a long phrase into an independent instruction.
      if (continuous) {
        if (exhausted || loud) gap = separateAt;
        exhausted = false;
        if (!loud) gap--;
      }
      return;
    }
    if (!voiced && !loud && frames.length >= 10) frames.shift();
    if (frames.length >= maxFrames - 10) {
      const keepListening = continuous && !primed;
      reset();
      continuous = active = keepListening;
      exhausted = true;
      return;
    }
    frames.push(data);
    if (loud) {
      discard();
      voiced++;
      // Three consecutive drops can put inference on the last voiced frame.
      // Keep that entire frame. Any later voiced sample block discards this
      // attempt, and neither silence counter advances until the next block.
      falling = !quiet && power < lastVoicedPower * 0.6 ? falling + 1 : 0;
      lastVoicedPower = power;
      quiet = guardQuiet = silent = 0;
      if (canPrepareClick && !attempts && voiced >= 35 && falling >= 3 && power < 500 ** 2) prepare(true);
    } else if (voiced) {
      quiet++;
      guardQuiet = audible ? 0 : guardQuiet + 1;
      // Even below the silence threshold, a 12 dB rise can be the first
      // frame of the next word. Let that frame break the early-review streak.
      silent = power <= 70 ** 2 && !(silent && rising) ? silent + 1 : 0;
      const fading = quiet === 2 && power < 200 ** 2 && power < previousPower * 0.6;
      previousPower = power;
      if (fading || (quiet >= earlyPrepareAt && quiet <= prepareAt)) prepare(fading);

      // An unclaimed segment must never turn into the next utterance.
      if (quiet >= separateAt && (!active || continuous)) {
        const keepListening = continuous && !primed;
        reset();
        continuous = active = keepListening;
      }
    }
  }

  return {
    reset,
    // Snapshot and review may overlap the last part of the pause. Never release the
    // one-shot authorization until all 360 ms have arrived, including the rest of the packet.
    whenQuiet(send: () => void) {
      if (hold) ready = send;
      else send();
    },
    // A pin can arrive before the first speech-start event. Prepare at most one
    // segment while waiting. Only a pin spanning all audible input may open
    // that first turn. A timeout or overlong segment consumes that chance.
    prime(fromSilence = false) {
      reset();
      primed = true;
      continuous = active = fromSilence;
      // Match the rolling 200 ms of context that later commands have. Real
      // microphone frames replace these zeros without waiting for more audio.
      if (fromSilence) frames = Array<Buffer>(10).fill(Buffer.alloc(frameBytes));
    },
    listen(requireGap = false) {
      reset();
      continuous = active = true;
      if (requireGap) gap = separateAt;
    },
    start(keepListening = false) {
      if (continuous && keepListening) {
        primed = false;
        return;
      }
      if (active) reset();
      primed = false;
      continuous = keepListening;
      active = true;
      prepare();
    },
    push(pcm: Uint8Array) {
      const buf = tail.length ? Buffer.concat([tail, pcm]) : Buffer.from(pcm);
      let offset = 0;
      for (; offset + frameBytes <= buf.length; offset += frameBytes) frame(buf.subarray(offset, offset + frameBytes));
      tail = Buffer.from(buf.subarray(offset));
      // A packet may also contain the first sound of a correction after the pause.
      if (!hold && ready) {
        const send = ready;
        ready = undefined;
        send();
      }
      commit();
    },
  };
}
