import { expect, test } from "bun:test";
import { commandHint } from "../browser/voice/command-hint";

const start = "session.speech.started";
const input = "session.input_transcript.delta";
const ambiguous = "session.command.ambiguous";
const phrase = "Aponte para o botão Aplicar-se e clicar. ";

test("the desktop can offer a button only after a fresh conflicting utterance", () => {
  for (const [spoken, button] of [
    [phrase, "Aplicar"],
    ["Aponte para o botão Aplicar se clicar.", "Aplicar"],
    ["Point to the Apply button and click.", "Apply"],
    ["Aponta no botão Ações e clica", "Ações"],
  ]) {
    const hint = commandHint();
    hint(start);
    hint("session.output_transcript.delta", "Aponte para o botão Outro e clique");
    expect(hint(input, spoken)).toBeUndefined();
    expect(hint(ambiguous, "Click Send")).toEqual({ button });
    expect(hint(ambiguous)?.button).toBeUndefined();
  }
});

test("no label from assistant output, hints, old turns or a second transcript", () => {
  const hint = commandHint();
  for (const sequence of [
    [input],
    [start, "session.output_transcript.delta"],
    [start, input, start],
    [start, input, input],
    [start, input, "session.point.changed"],
    [start, input, "session.output.done"],
  ]) {
    for (const event of sequence) hint(event, phrase);
    expect(hint(ambiguous, phrase)?.button).toBeUndefined();
  }
});

test("a refusal, modifier, extra target or unsafe label falls back to empty correction", () => {
  for (const spoken of [
    "Não clique em Aplicar.",
    "Clique em Aplicar. Não clique!",
    "Aponte para o botão Aplicar, sem clicar.",
    "Aponte para o botão Aplicar e Salvar e clique",
    "Aponte para o botão não e clique",
    "Point to the stop button and click.",
    "Point to the Apply button and click. Send it",
    "Aponte para o botão Apli\u202ecar e clique",
    "Aponte para o botão Aplicar e clique\n",
    "Aponte para o botão Aplicar na Agenda e clique",
    "Point to the <Apply> button and click",
    "Aponte para o botão Aplicar e clique. Espere.",
  ]) {
    const hint = commandHint();
    hint(start);
    hint(input, spoken);
    expect(hint(ambiguous)?.button).toBeUndefined();
  }
});
