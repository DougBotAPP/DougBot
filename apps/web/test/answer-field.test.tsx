import { afterEach, expect, spyOn, test } from "bun:test";
import type { ArtifactDetail } from "@dougbot/client";
import { fakeMicrophone } from "@dougbot/ui/testing";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { ChoicesCard } from "@/components/blocks/ChoicesCard";
import { ADA_ID, createFakeApi, ENG_ID, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
  restore = () => {};
});

/** The card with "Outra resposta" open; `sent` holds each written answer, `heard` each recording read. */
async function open({ voice = true, dictate }: { voice?: boolean; dictate?: () => Promise<{ text: string }> } = {}) {
  if (voice) restore = fakeMicrophone();
  const state = seedState();
  state.media = { ...state.media, voiceAvailable: voice };
  const api = createFakeApi(state);
  api.artifacts.get = async (_orgId, id) =>
    ({
      id,
      title: "Reunião",
      kind: "choices",
      channelId: ENG_ID,
      createdBy: { type: "agent", id: ADA_ID },
      shownVersion: 1,
      content: {
        kind: "choices",
        questions: [{ question: "Qual horário vale?", options: [{ label: "10h" }, { label: "16h" }] }],
      },
    }) as unknown as ArtifactDetail;
  const sent: unknown[] = [];
  const answer = api.artifacts.answerChoices;
  api.artifacts.answerChoices = (...args) => {
    sent.push(args[4]);
    return answer(...args);
  };
  const heard: string[] = [];
  api.voice.dictate = async (_orgId, channelId) => {
    heard.push(channelId);
    return dictate ? dictate() : { text: "às dez de Madri" };
  };
  await renderPage(<ChoicesCard id="card-1" />, { api, org: true });
  await settle(6);
  await act(async () => fireEvent.click([...document.querySelectorAll(".choices__option")][2] as HTMLElement));
  await settle(2);
  return { sent, heard };
}

const field = () => screen().getByRole("textbox", { name: "Sua resposta" }) as HTMLTextAreaElement;
const button = (name: string) => screen().getByRole("button", { name }) as HTMLButtonElement;
const write = (value: string) => act(async () => fireEvent.change(field(), { target: { value } }));
const realNow = performance.now.bind(performance);
let ahead = 0;
async function record() {
  await act(async () => {
    fireEvent.pointerDown(button("Gravar áudio"), { button: 0 });
    fireEvent.pointerUp(window);
  });
  await act(async () => {
    await screen().findByRole("group", { name: "Gravando áudio" });
    // A few frames, for the microphone to be heard.
    await Bun.sleep(100);
  });
  // Long enough to be a take (0.7 s), on the recorder's clock.
  ahead += 800;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + ahead);
  const microphone = restore;
  restore = () => {
    clock.mockRestore();
    microphone();
  };
}

test("⌘/Ctrl+Enter sends what was written, from the field and from any of its buttons; the keys are shown", async () => {
  for (const [modifier, from] of [
    ["metaKey", () => field()],
    ["ctrlKey", () => button("Cancelar")],
  ] as const) {
    const { sent } = await open({ voice: false });
    expect(document.querySelector(".answer__keys")?.textContent).toContain("↵");
    await act(async () => fireEvent.keyDown(from(), { key: "Enter", [modifier]: true }));
    expect(sent).toEqual([]);
    await write("  10h de Madri  ");
    await act(async () => fireEvent.keyDown(from(), { key: "Enter", [modifier]: true }));
    await settle(6);
    expect(sent).toEqual([["10h de Madri"]]);
    cleanup();
  }
});

test("a recording's words land after what was typed, to read before they go", async () => {
  const { sent, heard } = await open();
  await write("Pode ser");
  await record();
  // The take stands in the place of Cancelar and the microphone, beside Enviar.
  expect(screen().getByRole("group", { name: "Gravando áudio" })).toBeTruthy();
  expect(screen().queryByRole("button", { name: "Cancelar" })).toBeNull();
  await act(async () => fireEvent.click(button("Parar e escrever")));
  await settle(4);
  expect(heard).toEqual([ENG_ID]);
  expect(field().value).toBe("Pode ser às dez de Madri");
  expect(document.activeElement).toBe(field());
  expect(sent).toEqual([]);
  await act(async () => fireEvent.keyDown(field(), { key: "Enter", metaKey: true }));
  await settle(6);
  expect(sent).toEqual([["Pode ser às dez de Madri"]]);
});

test("⌘Enter, or Enviar, while it records ends it and sends what was said", async () => {
  for (const go of [
    () => fireEvent.keyDown(document.body, { key: "Enter", metaKey: true }),
    () => fireEvent.click(button("Enviar")),
  ]) {
    const { sent } = await open();
    await record();
    await act(async () => void go());
    await settle(8);
    expect(sent).toEqual([["às dez de Madri"]]);
    cleanup();
    restore();
  }
});

test("Esc drops the take and keeps what was typed; a failed reading sends nothing and says so", async () => {
  const { sent, heard } = await open({ dictate: () => Promise.reject(new Error("no engine")) });
  await write("Pode ser");
  await record();
  await act(async () => void fireEvent.keyDown(document.body, { key: "Escape" }));
  expect(heard).toEqual([]);
  expect(field().value).toBe("Pode ser");
  await record();
  await act(async () => void fireEvent.keyDown(document.body, { key: "Enter", metaKey: true }));
  await settle(8);
  expect(heard).toEqual([ENG_ID]);
  expect(sent).toEqual([]);
  expect(field().value).toBe("Pode ser");
  expect(document.body.textContent).toContain("Não deu para transformar o que você disse em texto.");
  expect(button("Enviar").disabled).toBe(false);
});

test("with no voice here and no recognition in the browser there is no microphone", async () => {
  await open({ voice: false });
  expect(screen().queryByRole("button", { name: "Gravar áudio" })).toBeNull();
});

test("every card that takes an answer in words uses the one field, and its take fits the narrowest card", async () => {
  const src = (path: string) => Bun.file(new URL(`../src/components/${path}`, import.meta.url)).text();
  for (const card of ["ChatCards.tsx", "blocks/ChoicesCard.tsx"]) {
    const code = await src(card);
    expect(code).toContain("<AnswerField");
    expect(code).not.toContain("question.placeholder");
  }
  const css = await src("answer-field.css");
  expect(css).toMatch(/max-width: 240px\) \{\s*\.answer__acts:has\(> \.answer__take\) \{\s*flex-wrap: wrap/);
});
