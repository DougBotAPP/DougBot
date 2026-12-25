import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ApiClient } from "@dougbot/client";
import { fakeMicrophone } from "@dougbot/ui/testing";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
  restore = () => {};
});

type VoiceInput = Parameters<ApiClient["voice"]["send"]>[2];
const SAID = "Manda 2 caixas para a Marina por R$ 50 às 15h";

async function openReview() {
  restore = fakeMicrophone();
  const state = seedState({ media: { voiceAvailable: true } });
  const api = createFakeApi(state);
  const sent: VoiceInput[] = [];
  api.voice.send = async (_org, _channel, input) => {
    sent.push(input);
    return { clipId: "clip-1" };
  };
  api.voice.dictate = async () => ({ text: SAID });
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
  await settle(6);
  await act(async () => {
    fireEvent.pointerDown(screen().getByRole("button", { name: "Gravar áudio" }), { button: 0 });
    fireEvent.pointerUp(window);
  });
  const review = await waitFor(() => screen().getByRole("button", { name: "Revisar o texto" }));
  // A frame after the recorder's own: it has heard the microphone.
  await act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
  // Long enough to be a take (the recorder drops one under 700 ms), without waiting for it.
  const real = performance.now.bind(performance);
  const later = spyOn(performance, "now").mockImplementation(() => real() + 800);
  try {
    await act(async () => fireEvent.click(review));
  } finally {
    later.mockRestore();
  }
  await settle(6);
  const dialog = screen().getByRole("dialog", { name: "Revisar antes de enviar" });
  return { dialog, sent, state };
}

describe("the voice eraser", () => {
  test("only the facts are fields; the corrected words go with the audio as its text", async () => {
    const { dialog, sent } = await openReview();
    const fields = within(dialog).getAllByRole("textbox") as HTMLInputElement[];
    expect(fields.map((f) => f.value)).toEqual(["2 caixas", "Marina", "R$ 50", "15h"]);
    const price = within(dialog).getByRole("textbox", { name: "Preço, falado R$ 50" });
    await act(async () => fireEvent.change(price, { target: { value: "R$ 500" } }));
    expect(dialog.textContent).toContain("R$ 50→R$ 500");
    expect(dialog.textContent).toContain("O áudio vai como foi gravado");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Enviar áudio" })));
    await settle(6);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.review).toEqual({
      said: SAID,
      fixes: [{ kind: "price", start: 33, end: 38, from: "R$ 50", to: "R$ 500" }],
    });
    expect(screen().queryByRole("dialog", { name: "Revisar antes de enviar" })).toBeNull();
  });

  test("a field left empty can't go, and 'Só o texto corrigido' sends no audio", async () => {
    const { dialog, sent } = await openReview();
    const time = within(dialog).getByRole("textbox", { name: "Horário, falado 15h" });
    await act(async () => fireEvent.change(time, { target: { value: " " } }));
    expect((within(dialog).getByRole("button", { name: "Enviar áudio" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => fireEvent.change(time, { target: { value: "16h" } }));
    await act(async () => fireEvent.click(within(dialog).getByText("Só o texto corrigido")));
    expect(dialog.textContent).toContain("O áudio é apagado");
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Enviar só o texto" })));
    await settle(8);
    expect(sent).toEqual([]);
    const posted = [...document.querySelectorAll("article[data-message-id]")].map((a) => a.textContent ?? "");
    expect(posted.some((t) => t.includes("Manda 2 caixas para a Marina por R$ 50 às 16h"))).toBe(true);
  });
});
