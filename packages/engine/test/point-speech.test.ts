import { expect, test } from "bun:test";
import { pointSpeech } from "../src/desktop/point-speech";

const sound = (frames: number) => Buffer.alloc(frames * 960, 8);
const silence = (frames: number) => Buffer.alloc(frames * 960);
const tick = () => Bun.sleep(0);

function fixture() {
  const submitted: string[] = [];
  const jobs: { signal: AbortSignal; pcm: Uint8Array; resolve(words: string): void }[] = [];
  const stream = pointSpeech(
    "org",
    (org, pcm, signal) => {
      expect(org).toBe("org");
      return new Promise((resolve) => jobs.push({ signal, pcm, resolve }));
    },
    (words) => {
      submitted.push(words);
      return undefined;
    },
  );
  return { stream, jobs, submitted };
}

test("a local point needs both the provider's turn and the complete pause, including split PCM samples", async () => {
  const { stream, jobs, submitted } = fixture();
  const audio = Buffer.concat([sound(12), silence(6)]);
  for (let i = 0; i < audio.length; i += 701) stream.push(audio.subarray(i, i + 701));
  expect(jobs).toHaveLength(0);
  stream.start();
  expect(Buffer.from(jobs[0]?.pcm ?? [])).toEqual(Buffer.concat([sound(12), silence(10)]));
  jobs[0]?.resolve("Point to Apply.");
  await tick();
  stream.push(silence(5));
  expect(submitted).toEqual([]);
  stream.push(silence(1));
  stream.push(silence(50));
  expect(submitted).toEqual(["Point to Apply."]);
});

test("resuming inside a packet revokes even an already prepared result", async () => {
  const { stream, jobs, submitted } = fixture();
  stream.start();
  stream.push(Buffer.concat([sound(12), silence(6)]));
  jobs[0]?.resolve("Point to Apply.");
  await tick();
  stream.push(Buffer.concat([silence(12), sound(8), silence(18)]));
  expect(jobs[0]?.signal.aborted).toBe(true);
  expect(submitted).toEqual([]);
  jobs[1]?.resolve("Point to Apply. Wait, no.");
  await tick();
  expect(submitted).toEqual(["Point to Apply. Wait, no."]);
});

test("a reset, another provider turn or an overlong recording discards late results", async () => {
  for (const reason of ["reset", "new", "long"]) {
    const { stream, jobs, submitted } = fixture();
    stream.start();
    stream.push(Buffer.concat([sound(12), silence(18)]));
    if (reason === "reset") stream.reset();
    if (reason === "new") stream.start();
    if (reason === "long") stream.push(sound(400));
    jobs[0]?.resolve("Aponte para Aplicar.");
    await tick();
    expect(jobs[0]?.signal.aborted).toBe(true);
    expect(submitted).toEqual([]);
  }
});

test("one turn has bounded attempts, even if the recognizer fails", async () => {
  let n = 0;
  const submitted: string[] = [];
  const stream = pointSpeech(
    "org",
    async () => {
      n++;
      throw new Error("offline");
    },
    (text) => {
      submitted.push(text);
      return undefined;
    },
  );
  stream.start();
  for (let i = 0; i < 10; i++) stream.push(Buffer.concat([sound(10), silence(18)]));
  await tick();
  expect(n).toBe(3);
  expect(submitted).toEqual([]);
});

test("continuous capture discards old phrases on timeout, a long monologue and a new pin", async () => {
  const { stream, jobs, submitted } = fixture();
  stream.listen(true);
  stream.push(Buffer.concat([sound(12), silence(45)]));
  expect(jobs).toHaveLength(0);
  stream.push(Buffer.concat([sound(12), silence(45)]));
  expect(jobs[0]?.signal.aborted).toBe(true);
  jobs[0]?.resolve("Point to Apply.");
  stream.push(Buffer.concat([sound(401), silence(45)]));
  stream.push(Buffer.concat([sound(15), silence(18)]));
  expect(jobs).toHaveLength(2);
  jobs[1]?.resolve("Point to Cancel.");
  await tick();
  expect(submitted).toEqual(["Point to Cancel."]);
  stream.push(Buffer.concat([sound(12), silence(18)]));
  expect(jobs).toHaveLength(2);
});

test("speech after a local submission revokes a pending automatic decision once", async () => {
  let revoked = 0;
  let submitted = 0;
  const stream = pointSpeech(
    "org",
    async () => "Point to Apply.",
    () => {
      submitted++;
      return () => {
        revoked++;
      };
    },
  );
  stream.listen();
  stream.push(Buffer.concat([sound(12), silence(18)]));
  await tick();
  expect(submitted).toBe(1);
  expect(revoked).toBe(0);
  stream.push(sound(15));
  expect(revoked).toBe(1);
  stream.push(silence(45));
  stream.push(Buffer.concat([sound(12), silence(18)]));
  await tick();
  expect(submitted).toBe(2);
  stream.push(silence(27));
  stream.push(sound(15));
  expect(revoked).toBe(2);
});

test("a faint sound during the pause prevents a premature point and a correction still cancels it", async () => {
  const { stream, jobs, submitted } = fixture();
  const faint = Buffer.alloc(960);
  for (let i = 0; i < faint.length; i += 2) faint.writeInt16LE(120, i);
  stream.start();
  stream.push(Buffer.concat([sound(12), silence(11)]));
  jobs[0]?.resolve("Point to Apply.");
  await tick();
  stream.push(Buffer.concat([faint, silence(5)]));
  expect(submitted).toEqual([]);
  stream.push(sound(9));
  expect(jobs[0]?.signal.aborted).toBe(true);
  stream.push(Buffer.concat(Array(17).fill(faint)));
  jobs[1]?.resolve("Point to Apply. Wait, no.");
  await tick();
  expect(submitted).toEqual([]);
  stream.push(faint);
  expect(submitted).toEqual(["Point to Apply. Wait, no."]);
});

test("preparing a point overlaps the pause but movement waits for all 360 ms of audio", async () => {
  for (const ending of ["complete", "correction", "reset"]) {
    const events: string[] = [];
    const stream = pointSpeech(
      "org",
      async () => "Point to Apply.",
      () => {
        events.push("prepare");
        return () => events.push("revoke");
      },
    );
    stream.listen();
    stream.push(Buffer.concat([sound(12), silence(12)]));
    await tick();
    stream.whenQuiet(() => events.push("ready"));
    stream.push(silence(5));
    expect(events).toEqual(["prepare"]);
    if (ending === "reset") stream.reset();
    stream.push(ending === "correction" ? Buffer.concat([silence(1), sound(1)]) : silence(1));
    stream.push(silence(50));
    expect(events).toEqual(["prepare", ending === "complete" ? "ready" : "revoke"]);
  }
});

test("a fading tail starts recognition at 80 ms, but reserves the third attempt for a longer pause", async () => {
  const { stream, jobs, submitted } = fixture();
  const faint = Buffer.alloc(960);
  for (let i = 0; i < faint.length; i += 2) faint.writeInt16LE(150, i);
  stream.listen();
  stream.push(Buffer.concat([sound(12), faint, faint, faint]));
  expect(jobs).toHaveLength(0);
  stream.push(silence(1));
  expect(jobs).toHaveLength(1);
  stream.push(Buffer.concat([sound(9), silence(4)]));
  expect(jobs).toHaveLength(2);
  stream.push(Buffer.concat([sound(9), silence(5)]));
  expect(jobs).toHaveLength(2);
  expect(jobs.every((job) => job.signal.aborted)).toBe(true);
  stream.push(silence(1));
  expect(jobs).toHaveLength(3);
  jobs[2]?.resolve("Point to Apply. Wait, no.");
  await tick();
  stream.push(silence(5));
  expect(submitted).toEqual([]);
  stream.push(silence(1));
  expect(submitted).toEqual(["Point to Apply. Wait, no."]);
});

test("a low voice ending allows review at 240 ms while motion still waits for the full pause", async () => {
  const faint = Buffer.alloc(960);
  for (let i = 0; i < faint.length; i += 2) faint.writeInt16LE(130, i);
  const events: string[] = [];
  const stream = pointSpeech(
    "org",
    async () => "Point to Apply.",
    () => {
      events.push("review");
      return () => events.push("cancel");
    },
  );
  stream.listen();
  stream.push(Buffer.concat([sound(11), faint, faint, faint, faint, silence(7)]));
  await tick();
  expect(events).toEqual([]);
  stream.push(silence(1));
  expect(events).toEqual(["review"]);
  stream.whenQuiet(() => events.push("move"));
  stream.push(Buffer.concat([silence(5), sound(8)]));
  expect(events).toEqual(["review", "cancel"]);
});

test("an early review preserves a correction split between PCM bytes when inference finishes", async () => {
  let revoked = 0;
  const stream = pointSpeech(
    "org",
    async () => "Point to Apply.",
    () => () => {
      revoked++;
    },
  );
  stream.listen();
  const correction = sound(1);
  stream.push(Buffer.concat([sound(12), silence(12), correction.subarray(0, 959)]));
  await tick();
  expect(revoked).toBe(0);
  stream.push(correction.subarray(959));
  expect(revoked).toBe(1);
});

test("packet boundaries cannot let an early approval escape a correction", async () => {
  // Exercise different frame alignments, including a split 16-bit sample and a
  // packet that contains both the end of the pause and the start of new speech.
  for (const length of [12, 17, 26]) {
    for (const bytes of [960, 1920, 3840, 473]) {
      for (const gap of [4, 6, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
        const events: string[] = [];
        const stream = pointSpeech(
          "org",
          async () => "Point to Apply.",
          () => {
            events.push("review");
            queueMicrotask(() => stream.whenQuiet(() => events.push("move")));
            return () => events.push("cancel");
          },
        );
        stream.listen();
        const complete = gap === 18;
        const audio = Buffer.concat([sound(length), silence(gap), complete ? silence(3) : sound(10)]);
        for (let i = 0; i < audio.length; i += bytes) {
          stream.push(audio.subarray(i, i + bytes));
          await Promise.resolve();
          await Promise.resolve();
        }
        const expected = complete ? ["review", "move"] : events.length ? ["review", "cancel"] : [];
        expect({ length, bytes, gap, events }).toEqual({ length, bytes, gap, events: expected });
      }
    }
  }
});

test("a primed first utterance overlaps a late speech start without opening its own turn", async () => {
  for (const outcome of ["started", "repinned", "expired", "corrected"]) {
    const { stream, jobs, submitted } = fixture();
    stream.prime();
    stream.push(Buffer.concat([sound(12), silence(18)]));
    expect(jobs).toHaveLength(1);
    jobs[0]?.resolve("Point to Apply.");
    await tick();
    expect(submitted).toEqual([]);
    if (outcome === "repinned") stream.prime();
    if (outcome === "expired") stream.push(silence(27));
    if (outcome === "corrected") stream.push(sound(8));
    stream.start(true);
    expect(submitted).toEqual([]);
    stream.push(silence(1));
    expect(submitted).toEqual(outcome === "started" ? ["Point to Apply."] : []);
    expect(jobs).toHaveLength(1);
  }
});

test("an onset below the silence threshold does not consume an attempt or commit a partial sentence", async () => {
  const { stream, jobs, submitted } = fixture();
  const faint = Buffer.alloc(960);
  for (let i = 0; i < faint.length; i += 2) faint.writeInt16LE(25, i);
  stream.listen();
  stream.push(Buffer.concat([sound(12), silence(3), faint]));
  expect(jobs).toHaveLength(0);
  stream.push(Buffer.concat([sound(12), silence(11)]));
  jobs[0]?.resolve("Point to Apply.");
  await tick();
  stream.push(faint);
  expect(submitted).toEqual([]);
  stream.push(Buffer.concat([sound(10), silence(18)]));
  expect(jobs[0]?.signal.aborted).toBe(true);
  jobs[1]?.resolve("Point to Apply, wait, no.");
  await tick();
  expect(submitted).toEqual(["Point to Apply, wait, no."]);
});

test("explicit no-click endings can start review at 200 ms but still need 360 ms to move", async () => {
  for (const text of ["Aponte para Aplicar, sem clicar.", "Point to Apply without clicking!"]) {
    for (const correction of [true, false]) {
      const events: string[] = [];
      const stream = pointSpeech(
        "org",
        async () => text,
        () => {
          events.push("review");
          return () => events.push("cancel");
        },
      );
      stream.listen();
      stream.push(Buffer.concat([sound(12), silence(9)]));
      await tick();
      expect(events).toEqual([]);
      stream.push(silence(1));
      expect(events).toEqual(["review"]);
      stream.whenQuiet(() => events.push("move"));
      stream.push(silence(7));
      expect(events).toEqual(["review"]);
      stream.push(correction ? sound(1) : silence(1));
      expect(events).toEqual(["review", correction ? "cancel" : "move"]);
    }
  }
});

test("a pin from silence cannot promote the next phrase after a missed or overlong first phrase", async () => {
  for (const frames of [4, 12, 401]) {
    const { stream, jobs, submitted } = fixture();
    stream.prime(true);
    stream.push(Buffer.concat([sound(frames), silence(45)]));
    if (frames === 12) expect(jobs[0]?.signal.aborted).toBe(true);
    stream.push(Buffer.concat([sound(12), silence(18)]));
    for (const job of jobs) job.resolve("Point to Apply.");
    await tick();
    expect(submitted).toEqual([]);
  }
});

test("a first pin gives recognition the same leading context without adding to the pause", () => {
  for (const n of [0, 4, 10, 14]) {
    const { stream, jobs } = fixture();
    stream.prime(true);
    const background = Buffer.alloc(960);
    for (let i = 0; i < 960; i += 2) background.writeInt16LE(60, i);
    stream.push(Buffer.concat([...Array(n).fill(background), sound(12), silence(4)]));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.pcm).toEqual(
      Buffer.concat([silence(Math.max(0, 10 - n)), ...Array(Math.min(n, 10)).fill(background), sound(12), silence(10)]),
    );
  }
});

test("a trailing control type or closing phrase can enter review at 200 ms, with a quiet correction still able to veto motion", async () => {
  for (const words of [
    "Point to the Save button.",

    "Leva o mouse até o botão Aplicar, por favor.",
  ]) {
    for (const onset of [0, 25, 120, 400]) {
      const events: string[] = [];
      const stream = pointSpeech(
        "org",
        async () => words,
        () => {
          events.push("review");
          return () => events.push("cancel");
        },
      );
      stream.listen();
      stream.push(Buffer.concat([sound(12), silence(9)]));
      await tick();
      expect(events).toEqual([]);
      stream.push(silence(1));
      expect(events).toEqual(["review"]);
      stream.whenQuiet(() => events.push("move"));
      stream.push(silence(7));
      expect(events).toEqual(["review"]);
      const last = silence(1);
      for (let i = 0; i < last.length; i += 2) last.writeInt16LE(onset, i);
      stream.push(last);
      stream.push(silence(45));
      expect(events).toEqual(["review", onset ? "cancel" : "move"]);
    }
  }
});

test("an internal pause after a Portuguese button label still allows a closing phrase", async () => {
  const { stream, jobs, submitted } = fixture();
  stream.listen();
  stream.push(Buffer.concat([sound(12), silence(11)]));
  jobs[0]?.resolve("Leva o mouse até o botão Aplicar.");
  await tick();
  expect(submitted).toEqual([]);
  stream.push(Buffer.concat([sound(10), silence(10)]));
  jobs[1]?.resolve("Leva o mouse até o botão Aplicar, por favor.");
  await tick();
  expect(submitted).toEqual(["Leva o mouse até o botão Aplicar, por favor."]);
});

test("a quiet frame with a speech peak cannot count toward the 360 ms correction window", async () => {
  for (const peak of [-500, 500, 2000]) {
    for (const correction of [false, true]) {
      const events: string[] = [];
      const stream = pointSpeech(
        "org",
        async () => "Point to the Save button.",
        () => {
          events.push("review");
          return () => events.push("cancel");
        },
      );
      stream.listen();
      // A soft consonant can end at the last sample without crossing the
      // average speech threshold of either of these two frames.
      const end = silence(2);
      end.writeInt16LE(peak, end.length - 2);
      const quiet = silence(10);
      for (let i = 0; i < quiet.length; i += 2) quiet.writeInt16LE(30, i);
      stream.push(Buffer.concat([sound(12), end, quiet]));
      await tick();
      expect(events).toEqual(["review"]);
      stream.whenQuiet(() => events.push("move"));
      // Against a low noise floor a single peak of 500 neither raises the
      // average by 12 dB nor raises it above the quiet threshold.
      const background = silence(7);
      for (let i = 0; i < background.length; i += 2) background.writeInt16LE(30, i);
      stream.push(background);
      expect(events).toEqual(["review"]);
      const last = silence(1);
      if (correction) last.writeInt16LE(peak, last.length - 2);
      stream.push(last.subarray(0, -1));
      expect(events).toEqual(["review"]);
      stream.push(last.subarray(-1));
      expect(events).toEqual(["review", correction ? "cancel" : "move"]);
    }
  }
});

test("navigation waits for all 360 ms and drops a partial click when speech resumes", async () => {
  for (const resume of [true, false]) {
    const { stream, jobs, submitted } = fixture();
    stream.listen();
    stream.push(sound(12));
    stream.push(silence(17));
    jobs[0]?.resolve("Clica no botão pesquisar.");
    await tick();
    expect(submitted).toEqual([]);
    stream.push(resume ? sound(1) : silence(1));
    expect(submitted).toEqual(resume ? [] : ["Clica no botão pesquisar."]);
  }
});

test("preparing navigation never releases a click before 360 ms, even on a split correction", async () => {
  for (const mode of ["quiet", "correction", "mute", "late"]) {
    const log: string[] = [];
    const detector = pointSpeech(
      "org",
      async () => "Clica no botão pesquisar.",
      () => {
        log.push("lookup");
        return () => log.push("cancel");
      },
      () => true,
    );
    detector.listen();
    detector.push(Buffer.concat([sound(12), silence(7)]));
    await tick();
    expect(log).toEqual(["lookup"]);
    if (mode !== "late") detector.whenQuiet(() => log.push("click"));
    detector.push(silence(10));
    if (mode === "mute") detector.reset();
    const last = silence(1);
    if (mode === "correction") last.writeInt16LE(500, 958);
    detector.push(last.subarray(0, 959));
    expect(log).not.toContain("click");
    detector.push(last.subarray(959));
    if (mode === "late") detector.whenQuiet(() => log.push("click"));
    expect(log).toEqual(["lookup", mode === "quiet" || mode === "late" ? "click" : "cancel"]);
  }
});

test("a falling tail can start inference once at 40 ms but a continuation discards it", async () => {
  const { stream, jobs, submitted } = fixture();
  const tail = Buffer.alloc(1920);
  for (let i = 0; i < tail.length; i += 2) tail.writeInt16LE(i < 960 ? 245 : 180, i);
  stream.listen();
  stream.push(Buffer.concat([sound(12), tail]));
  expect(jobs).toHaveLength(1);
  jobs[0]?.resolve("Point to Apply.");
  await tick();
  expect(submitted).toEqual([]);
  stream.push(Buffer.concat([sound(8), tail]));
  expect(jobs[0]?.signal.aborted).toBe(true);
  expect(jobs).toHaveLength(1);
  stream.push(silence(2));
  expect(jobs).toHaveLength(2);
  expect(submitted).toEqual([]);
});

test("decaying speech overlaps inference but never contributes to the correction clock", async () => {
  for (const continued of [false, true]) {
    const events: string[] = [];
    const pcm: Uint8Array[] = [];
    const detector = pointSpeech(
      "org",
      async (_, input) => {
        pcm.push(input);
        return "Click Search.";
      },
      () => {
        events.push("lookup");
        return () => events.push("cancel");
      },
      () => true,
    );
    detector.listen();
    const tail = Buffer.alloc(960 * 3);
    for (let i = 0; i < tail.length; i += 2) tail.writeInt16LE(i < 960 ? 1200 : i < 1920 ? 720 : 440, i);
    detector.push(Buffer.concat([sound(40), tail]));
    await tick();
    expect(pcm).toHaveLength(1);
    expect(Buffer.from(pcm[0] ?? []).subarray(40 * 960, 43 * 960)).toEqual(tail);
    expect(events).toEqual([]);
    if (continued) {
      detector.push(sound(3));
      detector.push(silence(3));
      expect(events).toEqual([]);
      continue;
    }
    detector.push(silence(17));
    detector.whenQuiet(() => events.push("click"));
    expect(events).toEqual(["lookup"]);
    detector.push(silence(1));
    expect(events).toEqual(["lookup", "click"]);
  }
});

test("a fading tail can start button lookup on the first silent frame while the next syllable still cancels it", async () => {
  for (const correction of [false, true]) {
    const events: string[] = [];
    const detector = pointSpeech(
      "org",
      async () => "Click Search.",
      () => {
        events.push("lookup");
        return () => events.push("cancel");
      },
      () => true,
    );
    detector.listen();
    const tail = silence(4);
    for (let i = 0; i < tail.length; i += 2) tail.writeInt16LE(i < 960 ? 250 : 120, i);
    detector.push(Buffer.concat([sound(12), tail]));
    await tick();
    expect(events).toEqual([]);
    detector.push(silence(1));
    expect(events).toEqual(["lookup"]);
    detector.whenQuiet(() => events.push("click"));
    detector.push(correction ? sound(1) : silence(12));
    expect(events).not.toContain("click");
    detector.push(silence(1));
    expect(events).toEqual(["lookup", correction ? "cancel" : "click"]);
  }
});
