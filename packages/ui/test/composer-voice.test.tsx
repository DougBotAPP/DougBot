import { afterEach, describe, expect, mock, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { Composer, ComposerFile, type ComposerProps } from "../src";
import type { VoiceNotice } from "../src/components/voice-recorder";
import { fakeMicrophone, composerVoiceLabels as LABELS } from "../testing/microphone";

let restore = () => {};
afterEach(() => {
  cleanup();
  restore();
});

function setup(start = "", rest: Partial<ComposerProps> = {}) {
  const stopped = mock(() => {});
  restore = fakeMicrophone(stopped);
  const takes: string[] = [];
  const notices: VoiceNotice[] = [];
  const sent: string[] = [];
  function Box({ scope }: { scope: string }) {
    const [v, setV] = useState(start);
    return (
      <Composer
        value={v}
        onChange={setV}
        onSend={(text) => sent.push(text)}
        label="Mensagem para #eng"
        placeholder="Fale com o time"
        sendLabel="Enviar"
        attachLabel="Anexar arquivo"
        onFiles={() => {}}
        emoji={{
          button: "Emoji",
          dialog: "Emojis",
          search: "Buscar emoji",
          noResults: "Nenhum emoji encontrado.",
          recent: "Usados recentemente",
          results: "Resultados",
          categories: {
            smileys: "Carinhas",
            people: "Pessoas e gestos",
            nature: "Natureza",
            food: "Comida e bebida",
            activities: "Atividades",
            travel: "Viagens e lugares",
            objects: "Objetos",
            symbols: "Símbolos",
          },
        }}
        voice={{
          scope,
          // The app reads the box itself when the take goes (`ChannelPage`): here, what it would read.
          onTake: () => takes.push(v),
          onNotice: (n) => notices.push(n),
          labels: LABELS,
        }}
        {...rest}
      />
    );
  }
  const view = render(<Box scope="c" />);
  return { takes, notices, sent, stopped, switchChannel: () => view.rerender(<Box scope="other" />) };
}

const field = () => screen.getByRole("textbox", { name: "Mensagem para #eng" }) as HTMLTextAreaElement;
const recorder = () => document.querySelector(".ac-composer__voice");
const take = () => document.querySelector(".ac-composer__attachments > .ac-composer__audio");
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const finish = () => act(async () => fireEvent.click(button(LABELS.finish)));
const wait = (ms: number) => act(() => Bun.sleep(ms));

async function record(duration = 800) {
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Gravar áudio" }), { button: 0 });
    fireEvent.pointerUp(window);
  });
  // Long enough to be a take (0.7 s), and past the click that follows the press.
  await wait(duration);
}

async function pause() {
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Pausar" })));
}

const key = (on: Element, init: KeyboardEventInit) => {
  let kept = true;
  act(() => {
    kept = fireEvent.keyDown(on, init);
  });
  return kept;
};

describe("record, attach, then send", () => {
  test("an agent at work: the microphone stands beside its stop, and an audio goes without stopping it", async () => {
    const stops = mock(() => {});
    const out = setup("", { working: { stopLabel: "Parar o Theo", onStop: stops } });
    expect(button("Parar o Theo").getAttribute("data-mode")).toBe("stop");
    await record();
    expect(recorder()).not.toBeNull();
    // While recording, the dedicated stop stays visible and clickable (doug-0226).
    await act(async () => fireEvent.click(button("Parar o Theo")));
    expect(stops).toHaveBeenCalledTimes(1);
    await finish();
    // With the audio attached the stop is still there beside Send.
    expect(button("Parar o Theo")).toBeTruthy();
    await act(async () => fireEvent.click(button(LABELS.send)));
    expect(out.takes).toHaveLength(1);
    expect(stops).toHaveBeenCalledTimes(1);
    // Sent, the box is empty again: stop and microphone, ready for the next one.
    expect(button("Parar o Theo").getAttribute("data-mode")).toBe("stop");
    expect(button(LABELS.record)).not.toBeNull();
  });

  test("the touch that started recording cannot click Finish in the microphone's old place", async () => {
    const out = setup();
    const microphone = button(LABELS.record);
    await act(async () => {
      fireEvent.pointerDown(microphone, { button: 0, pointerType: "touch" });
      fireEvent.pointerUp(microphone, { pointerType: "touch" });
    });
    expect(fireEvent.touchEnd(microphone, { cancelable: true })).toBe(false);
    expect(button(LABELS.finish)).toBeTruthy();
    expect(out.notices).toEqual([]);
    expect(out.takes).toEqual([]);
  });

  test("only the recorder during capture; finishing restores the regular box with a playable attachment", async () => {
    const out = setup("", {
      attachments: <ComposerFile name="tela.png" status="done" removeLabel="Remover tela.png" onRemove={() => {}} />,
      pills: <span>Contexto</span>,
    });
    const original = field();
    await record();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Contexto")).toBeNull();
    expect(document.querySelector(".ac-composer__attachments")).toBeNull();
    expect(screen.getAllByRole("button").map((control) => control.getAttribute("aria-label"))).toEqual([
      LABELS.discard,
      LABELS.pause,
      LABELS.finish,
    ]);
    expect(out.stopped).not.toHaveBeenCalled();
    await finish();
    expect(out.stopped).toHaveBeenCalledTimes(1);
    expect(out.takes).toEqual([]);
    expect(recorder()).toBeNull();
    expect(field()).toBe(original);
    expect(field().placeholder).toBe("Fale com o time");
    expect(document.activeElement).toBe(field());
    expect(screen.getByText("Contexto")).toBeTruthy();
    expect(take()?.parentElement?.firstElementChild).toBe(take());
    expect(take()?.parentElement?.textContent).toContain("tela.png");
    expect(take()?.contains(button(LABELS.player.play))).toBe(true);
    expect(take()?.contains(screen.getByRole("slider", { name: LABELS.player.seek }))).toBe(true);
    expect(take()?.contains(button(LABELS.discard))).toBe(true);
    expect(screen.queryByRole("button", { name: LABELS.record })).toBeNull();
    expect(button("Anexar arquivo").disabled).toBe(false);
    expect(button(LABELS.send).disabled).toBe(false);
  });

  test("releasing a hold attaches without sending, even with no text", async () => {
    const out = setup();
    const microphone = button(LABELS.record);
    fireEvent.pointerDown(microphone, { button: 0 });
    await wait(400);
    expect(recorder()).toBeTruthy();
    expect(screen.queryByRole("button", { name: LABELS.pause })).toBeNull();
    expect(screen.queryByRole("button", { name: LABELS.finish })).toBeNull();
    await wait(800);
    await act(async () => fireEvent.pointerUp(microphone));
    expect(out.takes).toEqual([]);
    expect(take()).toBeTruthy();
    fireEvent.click(button(LABELS.send));
    expect(out.takes).toEqual([""]);
    expect(take()).toBeNull();
  });

  test("too short: no attachment, no send, the original draft returns", async () => {
    const out = setup("anotações");
    await record(20);
    await finish();
    expect(take()).toBeNull();
    expect(out.notices).toEqual(["tooShort"]);
    expect(out.takes).toEqual([]);
    expect(field().value).toBe("anotações");
  });

  test("switching conversations drops the unsent recording", async () => {
    const out = setup();
    await record();
    await finish();
    expect(take()).toBeTruthy();
    out.switchChannel();
    expect(take()).toBeNull();
    expect(button("Enviar").disabled).toBe(true);
    expect(out.takes).toEqual([]);
  });

  test("with files attached and no typed text, data-typed stays off so the microphone stays available", () => {
    setup("", {
      canSendEmpty: true,
      attachments: <ComposerFile name="doc.pdf" status="done" removeLabel="Remover doc.pdf" onRemove={() => {}} />,
    });
    const root = document.querySelector(".ac-composer") as HTMLElement;
    expect(root.hasAttribute("data-typed")).toBe(false);
    expect(screen.getByRole("button", { name: "Gravar áudio" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Enviar" }) as HTMLButtonElement).disabled).toBe(false);

    act(() => fireEvent.change(field(), { target: { value: "   " } }));
    expect(root.hasAttribute("data-typed")).toBe(false);

    act(() => fireEvent.change(field(), { target: { value: "olá" } }));
    expect(root.hasAttribute("data-typed")).toBe(true);

    act(() => fireEvent.change(field(), { target: { value: "" } }));
    expect(root.hasAttribute("data-typed")).toBe(false);
  });
});

describe("recording shortcuts", () => {
  test("Enter finishes; only a new Enter from the field sends", async () => {
    const out = setup();
    await record();
    await act(async () => fireEvent.keyDown(document.body, { key: "Enter" }));
    expect(take()).toBeTruthy();
    key(field(), { key: "Enter", repeat: true });
    expect(out.takes).toEqual([]);
    key(field(), { key: "Enter" });
    expect(out.takes).toEqual([""]);
    expect(take()).toBeNull();
    expect(out.sent).toEqual([]);
  });

  test("Esc deletes it at once and says so; paused, Space listens", async () => {
    const out = setup();
    await record();
    await pause();
    expect(recorder()?.contains(button(LABELS.listen))).toBe(true);
    expect(recorder()?.contains(button(LABELS.resume))).toBe(true);
    expect(key(document.body, { key: " " })).toBe(false);
    key(document.body, { key: "Escape" });
    expect(take()).toBeNull();
    expect(field().placeholder).toBe("Fale com o time");
    expect(out.notices).toEqual(["deleted"]);
    expect(out.takes).toEqual([]);
  });

  test("Escape with a draft pauses while asking, then keeps the recording without sending", async () => {
    const out = setup("anotações");
    await record();
    key(document.body, { key: "Escape" });
    expect(screen.getByText(LABELS.askDiscard)).toBeTruthy();
    key(document.body, { key: "Enter" });
    expect(button(LABELS.resume)).toBeTruthy();
    await finish();
    expect(field().value).toBe("anotações");
    expect(take()).toBeTruthy();
    expect(out.takes).toEqual([]);
  });

  test("Enter on delete, reached with Tab, is delete's own: the take is never sent from it", async () => {
    const out = setup();
    await record();
    const trash = screen.getByRole("button", { name: "Apagar gravação" });
    act(() => trash.focus());
    expect(key(trash, { key: "Enter" })).toBe(true);
    await wait(20);
    expect(out.takes).toEqual([]);
  });

  test("a key an input method composes is never the take's", async () => {
    const out = setup();
    await record();
    expect(key(document.body, { key: "Enter", keyCode: 229 })).toBe(true);
    expect(key(document.body, { key: "Escape", isComposing: true })).toBe(true);
    await wait(20);
    expect(recorder()).toBeTruthy();
    expect(out.takes).toEqual([]);
  });
});

describe("text beside the take", () => {
  test("the field accepts text after a paused recording is attached; Enter sends both", async () => {
    const out = setup("olha a tela");
    await record();
    await pause();
    await finish();
    expect(field().value).toBe("olha a tela");
    expect(key(field(), { key: " " })).toBe(true);
    fireEvent.change(field(), { target: { value: "olha a tela agora" } });
    key(field(), { key: "Enter" });
    expect(out.takes).toEqual(["olha a tela agora"]);
    expect(out.sent).toEqual([]);
  });

  test("removing the audio leaves the text and other attachments intact", async () => {
    const out = setup("olha a tela", {
      attachments: <ComposerFile name="tela.png" status="done" removeLabel="Remover tela.png" onRemove={() => {}} />,
    });
    await record();
    await finish();
    fireEvent.click(button(LABELS.discard));
    expect(take()).toBeNull();
    expect(field().value).toBe("olha a tela");
    expect(button("Remover tela.png")).toBeTruthy();
    fireEvent.click(button("Enviar"));
    expect(out.takes).toEqual([]);
    expect(out.sent).toEqual(["olha a tela"]);
  });

  test("Esc never drops both: the row asks in place, Enter keeps, Apagar deletes the audio and the text stays", async () => {
    const out = setup("olha a tela");
    await record();
    await finish();
    key(field(), { key: "Escape" });
    expect(take()).toBeNull();
    expect(screen.getByText(LABELS.askDiscard)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Enter answers Manter: the take is back, nothing sent.
    await act(async () => {
      fireEvent.keyDown(field(), { key: "Enter" });
      await Bun.sleep(20);
    });
    expect(take()).toBeTruthy();
    expect(out.takes).toEqual([]);
    expect(out.notices).toEqual([]);
    key(field(), { key: "Escape" });
    expect(screen.getByText(LABELS.askDiscard)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apagar" })));
    expect(take()).toBeNull();
    expect(screen.queryByText(LABELS.askDiscard)).toBeNull();
    expect(out.notices).toEqual(["deleted"]);
    expect(field().value).toBe("olha a tela");
    expect(out.takes).toEqual([]);
  });

  test("Manter keeps the take and puts the focus back in the field", async () => {
    setup("olha a tela");
    await record();
    await finish();
    key(field(), { key: "Escape" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Manter" })));
    expect(take()).toBeTruthy();
    expect(document.activeElement).toBe(field());
  });

  test("uploads still running hold the take's send, as they hold a typed message's", async () => {
    const out = setup("olha a tela", { sendBlocked: true });
    await record();
    await finish();
    const send = screen.getByRole("button", { name: "Enviar áudio" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "Enter" });
      fireEvent.keyDown(field(), { key: "Enter" });
      await Bun.sleep(20);
    });
    expect(out.takes).toEqual([]);
    expect(take()).toBeTruthy();
  });
});

describe("the voice eraser (ADR 0100, addendum 2026-12-15)", () => {
  test("Revisar o texto ends the take and hands it to be read back, never sent", async () => {
    const reviewed: number[] = [];
    const takes: string[] = [];
    restore = fakeMicrophone();
    render(
      <Composer
        value=""
        onChange={() => {}}
        onSend={() => {}}
        label="Mensagem para #eng"
        sendLabel="Enviar"
        voice={{
          scope: "c",
          onTake: () => takes.push("take"),
          onReview: (t) => reviewed.push(t.durationMs),
          onNotice: () => {},
          labels: { ...LABELS, review: "Revisar o texto" },
        }}
      />,
    );
    await record();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Revisar o texto" }));
      await Bun.sleep(20);
    });
    expect(reviewed).toHaveLength(1);
    expect(takes).toEqual([]);
    expect(take()).toBeNull();
  });

  test("without onReview there is no such button", async () => {
    setup();
    await record();
    expect(screen.queryByRole("button", { name: "Revisar o texto" })).toBeNull();
  });
});
