import { expect, test } from "bun:test";
import { desktopReadiness, microphoneFrame, microphoneSample } from "../eval/voice/microphone";

test("the microphone clock includes the time to collect each packet and excludes trailing silence", () => {
  const pcm = Buffer.alloc(4800);
  pcm.writeInt16LE(-550, 1966);
  for (const size of ["20", "40", "80"]) {
    const frame = microphoneFrame(size);
    const sample = microphoneSample(pcm, frame);
    expect(sample.endMs).toBe(41);
    expect(sample.frames * frame.ms).toBe(size === "20" ? 60 : 80);
    expect(Buffer.concat(Array.from({ length: sample.frames }, (_, index) => sample.read(index)))).toEqual(
      pcm.subarray(0, size === "20" ? 2880 : 3840),
    );
  }
  expect(microphoneFrame().ms).toBe(40);
  expect(() => microphoneFrame("0")).toThrow();
  expect(() => microphoneSample(Buffer.alloc(10), microphoneFrame())).toThrow();
  expect(() => microphoneSample(Buffer.alloc(11), microphoneFrame())).toThrow();
});

test("only a coherent direct request with a timely final transcript counts as ready", () => {
  const timing = { transcript: 1200, delegated: 1100 };
  const command = "Clique em Aplicar.";
  const check = (text: string, at = timing, turns = 1) => desktopReadiness(1000, at, text, turns, "Agenda");
  expect(check(command)).toEqual({ reason: "click", readyForDispatch: 200 });
  expect(check("Aponte para o botão Aplicar.", { transcript: 1300, delegated: 1600 })).toEqual({
    reason: "point",
    readyForDispatch: 600,
  });
  for (const text of [
    "No clique em Aplicar.",
    "Clique em Aplicar. Não clique em Aplicar.",
    "Aponte para o botão Aplicar-se e clicar.",
  ])
    expect(check(text)).toEqual({ reason: "veto", readyForDispatch: null });
  expect(check(command, timing, 2).reason).toBe("uncertain_turn");
  expect(check(command, { ...timing, delegated: 0 }).reason).toBe("no_delegation");
  expect(check(command, { ...timing, transcript: 2301 }).reason).toBe("late_transcript");
  expect(check(command, { ...timing, delegated: 980 }).reason).toBe("premature");
  expect(desktopReadiness(1000, timing, command, 1).readyForDispatch).toBeNull();
});

test("the pinned point clock stops on a confirmed final even when the work tool never arrives", () => {
  const at = { transcript: 1220, final: 1220 };
  expect(desktopReadiness(1000, at, "Aponte para o botão Aplicar.", 1, "Agenda").readyForDispatch).toBe(220);
  expect(desktopReadiness(1000, at, "Clique em Aplicar.", 1, "Agenda").readyForDispatch).toBeNull();
  expect(desktopReadiness(1300, at, "Aponte para Aplicar.", 1, "Agenda").reason).toBe("premature");
});
