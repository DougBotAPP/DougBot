import { describe, expect, spyOn, test } from "bun:test";
import * as legs from "@dougbot/client/browser/voice/leg";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { AppProvider } from "../src/app";
import { DesktopStore } from "../src/control/store";
import { createElectronHost } from "../src/host/electron";
import { createFakeHost, type FakeHost } from "../src/host/fake";
import type { PointerAskInput, PointerOpenPayload, ScreenHitTarget } from "../src/host/types";
import { type AppLocale, createDesktopI18n } from "../src/i18n";
import { contains, inView, MAX_PINS, placePanel, region } from "../src/pointer/selection";
import { Pointer } from "../src/windows/Pointer";
import { until } from "./until";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const code: ScreenHitTarget = {
  app: "VS Code",
  label: "TypeError",
  text: "A line outside a cropped area",
  rect: { x: 40, y: 30, width: 240, height: 100 },
};
const design: ScreenHitTarget = { app: "Figma", rect: { x: 340, y: 30, width: 260, height: 100 } };

function controls(container: HTMLElement, host: FakeHost) {
  const get = <ElementType extends HTMLElement = HTMLElement>(selector: string) => {
    const node = container.querySelector<ElementType>(selector);
    if (!node) throw new Error(`Missing ${selector}`);
    return node;
  };
  const mouse = async (type: string, clientX: number, clientY: number, shiftKey = false) => {
    await act(async () => {
      get(".pt-targeting").dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX, clientY, shiftKey }));
    });
  };
  const key = async (key: string, options: KeyboardEventInit = {}, target: EventTarget = window) => {
    const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    await act(async () => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  const input = () => get<HTMLTextAreaElement>("textarea");
  return {
    container,
    host,
    get,
    mouse,
    key,
    input,
    click: (label: string) => act(async () => get(`button[aria-label="${label}"]`).click()),
    select: async (start = 120, end = start, more = false) => {
      await mouse("mousedown", start, 80, more);
      await mouse("mouseup", end, end === start ? 80 : 40, more);
    },
    type: (text: string) =>
      act(async () => {
        const field = input();
        Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
        field.dispatchEvent(new window.Event("input", { bubbles: true }));
      }),
  };
}

async function overlay(
  check: (ui: ReturnType<typeof controls>) => Promise<void>,
  configure?: (host: FakeHost) => void,
  language: AppLocale = "pt-BR",
) {
  const host = createFakeHost("pointer", "selfhost");
  host.pointerHit = async (x, y) => [code, design].find((item) => contains(item.rect, { x, y })) ?? null;
  configure?.(host);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <I18nextProvider i18n={createDesktopI18n(language, host.platform)}>
          <AppProvider host={host} store={new DesktopStore(host, {})}>
            <Pointer />
          </AppProvider>
        </I18nextProvider>,
      ),
    );
    await check(controls(container, host));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    for (const runner of host.runners.values()) runner.stop();
  }
}

describe("Pointer overlay", () => {
  test("speaks the app's language, not only Portuguese and English", () =>
    overlay(
      async ({ get, select }) => {
        expect(get(".pt-hint").textContent).toContain("Klicken oder ziehen");
        await select();
        expect(get<HTMLTextAreaElement>("textarea").placeholder).toBe("Dazu etwas fragen…");
        expect(get(".pt-quick-row").textContent).toContain("Zusammenfassen");
      },
      undefined,
      "de",
    ));

  test("the floating Mac logo stays idle until opened, follows arrow keys and minimizes without hiding", async () => {
    let reads = 0;
    let lastX = 0;
    await overlay(
      async ({ container, host, get, click }) => {
        const hide = spyOn(host, "pointerHide");
        expect(reads).toBe(0);
        expect(container.querySelector(".pt-panel")).toBeNull();
        const logo = get(".pt-companion__logo");
        expect(logo.querySelector(".db-face--alive")).toBeTruthy();
        const before = lastX;
        await act(async () => {
          logo.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
        });
        expect(lastX).toBe(before - 8);
        Object.assign(logo, { setPointerCapture: () => {} });
        const pointer = (type: string, x: number) => {
          const event = new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: 120, button: 0, detail: 1 });
          Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
          logo.dispatchEvent(event);
        };
        await act(async () => {
          pointer("pointerdown", 140);
          pointer("pointermove", 80);
          pointer("lostpointercapture", 80);
          pointer("click", 80);
        });
        expect(lastX).toBe(before - 68);
        expect(container.querySelector(".pt-panel")).toBeNull();
        await click("Abrir Doug");
        await until(() => container.querySelector(".pt-identity"));
        expect(get(".pt-identity").textContent).toBe("Doug");
        expect(reads).toBe(1);
        await click("Diminuir para a logo do Doug");
        expect(get(".pt-companion__logo").textContent).toBe("");
        expect(lastX).toBe(before - 68);
        expect(hide).not.toHaveBeenCalled();
        get(".pt-companion__logo").dispatchEvent(
          new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        );
        expect(hide).toHaveBeenCalledWith(true);
        localStorage.removeItem("pointer.floating.position");
      },
      (host) => {
        Object.assign(host, { fake: false });
        host.onPointerOpen = (listener) => {
          listener({ mode: "floating", display: { x: 0, y: 0, width: 900, height: 600 }, cursor: { x: 100, y: 100 } });
          return () => {};
        };
        host.pointerPanel = async (rect) => {
          if (rect) lastX = rect.x;
        };
        const read = host.pointerTargets.bind(host);
        host.pointerTargets = async () => {
          reads++;
          return { ...(await read()), defaultAgentId: "a-junin" };
        };
      },
    );
  });
  test("cold start buffers the latest shortcut during locale loading and delivers it only once", () => {
    const listeners = new Set<(payload: PointerOpenPayload) => void>();
    const bridge = {
      window: "pointer",
      on(event: string, listener: (payload: PointerOpenPayload) => void) {
        expect(event).toBe("pointer://open");
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    Object.assign(window, { __dougbotElectron: bridge });
    try {
      const host = createElectronHost();
      const seen: string[] = [];
      const payload: PointerOpenPayload = {
        mode: "quick",
        cursor: { x: 50, y: 30 },
        display: { x: 0, y: 0, width: 1200, height: 900 },
      };
      for (const listener of listeners) listener(payload);
      const first = host.onPointerOpen((session) => seen.push(session.mode));
      first();
      const second = host.onPointerOpen((session) => seen.push(session.mode));
      for (const listener of listeners) listener({ ...payload, mode: "pointing" });
      second();
      expect(seen).toEqual(["quick", "pointing"]);
      expect(listeners.size).toBe(0);
    } finally {
      Reflect.deleteProperty(window, "__dougbotElectron");
    }
  });

  test("fits at every edge and moves to the side when both vertical placements would cover pins", () => {
    const viewport = { width: 1280, height: 800 };
    const panel = { width: 464, height: 144 };
    const target = { x: 200, y: 600, width: 200, height: 110 };
    const voice = { x: 408, y: 16 };
    expect(placePanel([target], panel, viewport, voice)).toEqual(voice);
    expect(placePanel([target], panel, viewport, { x: 200, y: 590 })).toEqual({ x: 68, y: 444 });
    expect(placePanel([target], panel, viewport)).toEqual({ x: 68, y: 444 });
    expect(placePanel([{ ...target, y: 445 }, target], panel, viewport)).toEqual({ x: 412, y: 583 });
    expect(inView({ x: -400, y: 880 }, { width: 296, height: 540 }, { width: 320, height: 680 })).toEqual({
      x: 12,
      y: 128,
    });
    expect(region({ x: 10, y: 30 }, { x: 20, y: 50 })).toBeNull();
    expect(contains(code.rect, { x: 280, y: 80 })).toBe(false);
  });

  test("Doug opens first, Tab selects another agent, undo removes one region, and Enter locks the remaining selection", () =>
    overlay(async ({ get, select, key, input, container }) => {
      expect(get(".pt-identity").textContent).toBe("Doug");
      expect(await key("Tab")).toBe(true);
      expect(get(".pt-identity").textContent).toBe("Junin");
      await select(120, 120, true);
      await select(480, 340, true);
      expect(get(".pt-hint").textContent).toContain("2/5");
      await key("Backspace");
      await key("Enter");
      expect(document.activeElement).toBe(input());
      expect(get('[role="dialog"]').getAttribute("aria-label")).toBe("Junin");
      expect(container.querySelectorAll(".pt-pin")).toHaveLength(1);
      expect(get(".pt-pin").textContent).toContain("TypeError");
    }));

  for (const gesture of ["click", "Enter"]) {
    test(`${gesture} checks the current element when a second app replaces the hover at the same coordinates`, () =>
      overlay(async ({ host, get, key, select, container }) => {
        expect(get(".pt-tag__app").textContent).toBe(code.app);
        const priorities: boolean[] = [];
        host.pointerHit = async (_x, _y, confirm) => {
          priorities.push(confirm === true);
          return { ...design, rect: code.rect };
        };
        if (gesture === "Enter") await key("Enter");
        else await select();
        await until(() => container.querySelector(".pt-pin"));
        expect(get(".pt-pin").textContent).toContain(design.app);
        expect(get(".pt-pin").textContent).not.toContain(code.label);
        expect(priorities).toEqual([true]);
      }));
  }

  test("an outstanding hover at the click position cannot settle a click or follow later movement", () =>
    overlay(async ({ host, mouse, select, get, container }) => {
      const positions: number[] = [];
      let finishHover: (() => void) | undefined;
      const priorities: boolean[] = [];
      host.pointerHit = async (position, _y, confirm) => {
        priorities.push(confirm === true);
        positions.push(position);
        if (positions.length === 1) {
          await new Promise<void>((resolve) => {
            finishHover = resolve;
          });
          return code;
        }
        return { ...design, rect: code.rect };
      };
      await mouse("mousemove", 120, 80);
      await until(() => finishHover);
      await select();
      await mouse("mousemove", 600, 80);
      expect(container.querySelector(".pt-pin")).toBeNull();
      await act(async () => finishHover?.());
      await until(() => container.querySelector(".pt-pin"));
      expect(get(".pt-pin").textContent).toContain(design.app);
      expect(positions).toEqual([120, 120]);
      expect(priorities).toEqual([false, true]);
    }));

  test("a fast click on a different element waits for its hit instead of sending the old selection", () =>
    overlay(async ({ container, get, select }) => {
      await select(410);
      await until(() => container.querySelector(".pt-pin"));
      expect(get(".pt-pin").textContent).toContain("Figma");
      expect(get(".pt-identity").textContent).toBe("Doug");
    }));

  test("moving across apps releases the previous frame and keeps Doug", () =>
    overlay(async ({ get, container }) => {
      const target = get(".pt-targeting");
      expect(get(".pt-identity").textContent).toBe("Doug");
      let clientX = 290;
      const motion = setInterval(() => {
        target.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: clientX++, clientY: 210 }));
      }, 16);
      try {
        await until(() => !container.querySelector(".pt-frame"), 2000);
        expect(get(".pt-identity").textContent).toBe("Doug");
      } finally {
        clearInterval(motion);
      }
    }));

  test("Shift toggles a pin and distinguishes two selections from one app by title", () =>
    overlay(async ({ host, select, get, container }) => {
      await select(120, 120, true);
      await select(120, 120, true);
      expect(get(".pt-hint").textContent).not.toContain("1/5");
      await select(120, 120, true);
      host.pointerHit = async () => ({ ...design, app: code.app, label: "Settings\nDetails" });
      await select(400);
      await until(() => container.querySelector(".pt-pins"));
      expect([...container.querySelectorAll(".pt-pin__app")].map((node) => node.textContent)).toEqual([
        "TypeError",
        "Settings",
      ]);
    }));

  test("Look at this enters targeting without a draft on Wayland", () =>
    overlay(
      async ({ host, select, click, input, get }) => {
        const ask = spyOn(host, "pointerAsk");
        await select();
        await click("OLHA ISSO");
        await select(400);
        expect(input().value).toBe("");
        expect(get<HTMLButtonElement>('[aria-label="Enviar"]').disabled).toBe(true);
        expect(ask).not.toHaveBeenCalled();
      },
      (host) => {
        const targets = host.pointerTargets.bind(host);
        host.pointerTargets = async () => ({ ...(await targets()), wayland: true });
      },
    ));

  test("look at this selects a region without drafting or sending", () =>
    overlay(async ({ host, select, click, input, get, type, key }) => {
      const ask = spyOn(host, "pointerAsk");
      await select();
      expect(get('[aria-label="Mais ações"]').getAttribute("aria-pressed")).toBe("false");
      await click("Mais ações");
      expect(get('[aria-label="Explicar"]').textContent).toContain("Explicar");
      await click("Mais ações");
      await click("OLHA ISSO");
      await key("Escape");
      expect(input().value).toBe("");
      expect(get<HTMLButtonElement>('[aria-label="Enviar"]').disabled).toBe(true);
      expect(ask).not.toHaveBeenCalled();
      const open = spyOn(host, "pointerOpenSite").mockResolvedValueOnce(true);
      await type("abra o calendário");
      await click("Enviar");
      expect(open).toHaveBeenCalledWith("abra o calendário");
      expect(ask).not.toHaveBeenCalled();
    }));

  test("Option is scoped to the expanded bar and captures the selection for Doug", async () => {
    let aim: ((point: { x: number; y: number }) => void) | undefined;
    await overlay(
      async ({ container, host, click, select, type }) => {
        const ask = spyOn(host, "pointerAsk");
        expect(aim).toBeUndefined();
        await click("Abrir Doug");
        await until(() => container.querySelector(".pt-identity"));
        await act(async () => aim?.({ x: 100, y: 100 }));
        await select(190, 60);
        await until(() => container.querySelector(".pt-review img"));
        expect(ask).not.toHaveBeenCalled();
        await type("O que é isso?");
        await click("Enviar");
        expect(ask.mock.calls[0]?.[0].reviewId).toBeTruthy();
      },
      (host) => {
        Object.assign(host, { fake: false });
        host.onPointerAim = (listener) => {
          aim = listener;
          return () => {
            aim = undefined;
          };
        };
        host.onPointerOpen = (listener) => {
          listener({ mode: "floating", display: { x: 0, y: 0, width: 900, height: 600 }, cursor: { x: 100, y: 100 } });
          return () => {};
        };
      },
    );
  });

  test("reverse drag sends only the crop, stops at five and keeps the panel mounted across the reply", () =>
    overlay(async ({ host, select, get, click, type, input, key, container }) => {
      const sent: PointerAskInput[] = [];
      const ask = host.pointerAsk;
      host.pointerAsk = (request) => {
        sent.push(request);
        return ask(request);
      };
      for (let count = 0; count < MAX_PINS; count++) await select(170 + count * 30, 50, true);
      const panel = get(".pt-panel");
      expect(container.querySelectorAll(".pt-pin")).toHaveLength(MAX_PINS);
      expect(get<HTMLButtonElement>('[aria-label="Adicionar seleção"]').disabled).toBe(true);
      await type("Compare os itens");
      expect(await key("Enter", { shiftKey: true }, input())).toBe(false);
      expect(await key("Enter", { isComposing: true }, input())).toBe(false);
      expect(sent).toHaveLength(0);
      await click("Revisar antes de enviar");
      await until(() => container.querySelectorAll(".pt-review img").length === MAX_PINS);
      await click("Ampliar recorte 1");
      expect(container.querySelectorAll("figure[data-expanded]").length).toBe(1);
      expect(sent).toHaveLength(0);
      await click("Comparar agora");
      await until(() => container.querySelectorAll(".pt-review img").length === MAX_PINS * 2);
      await click("Enviar");
      expect(sent[0]?.pins).toHaveLength(MAX_PINS);
      expect(sent[0]?.screen?.text).toBeUndefined();
      expect(sent[0]?.screen?.rect).toEqual({ x: 50, y: 40, width: 120, height: 40 });
      expect(sent[0]?.reviewId).toBeTruthy();
      const question = get(".pt-question");
      await until(() => container.querySelector(".pt-response"));
      expect(get(".pt-panel")).toBe(panel);
      expect(get(".pt-question")).toBe(question);
      expect(get(".pt-origin").textContent).toContain("+4");
      await click("Apontar na tela");
      await key("Tab");
      await key("Escape");
      expect(get(".pt-response").textContent).toContain("Resumo");
      expect(get(".pt-panel").getAttribute("aria-label")).toBe("Doug");
    }));

  test("a failed comparison invalidates the first frame instead of sending it as a pair", () =>
    overlay(async ({ host, select, type, click, container }) => {
      const discarded = spyOn(host, "pointerDiscard");
      await select(190, 60);
      await type("Compare");
      await click("Revisar antes de enviar");
      await until(() => container.querySelector(".pt-review img"));
      host.pointerReview = async () => {
        throw new Error("screen off");
      };
      await click("Comparar agora");
      await until(() => container.querySelector('[role="alert"]'));
      expect(container.querySelector(".pt-review img")).toBeNull();
      expect(container.querySelector('[aria-label="Enviar"]')).toBeNull();
      expect(discarded).toHaveBeenCalledTimes(1);
    }));

  test("text pins never trigger a capture unless requested, and removing the image revokes it", () =>
    overlay(async ({ host, select, click, type, container }) => {
      const sent: PointerAskInput[] = [];
      const discarded: string[] = [];
      const ask = host.pointerAsk;
      const capture = spyOn(host, "pointerReview");
      host.pointerDiscard = async (id) => {
        discarded.push(id);
      };
      host.pointerAsk = (request) => {
        sent.push(request);
        return ask(request);
      };
      await select();
      await type("Sugira uma correção");
      expect(capture).not.toHaveBeenCalled();
      await click("Incluir imagens");
      await until(() => container.querySelector(".pt-review img"));
      expect(capture).toHaveBeenCalledTimes(1);
      await click("Remover imagens");
      expect(discarded).toHaveLength(1);
      await click("Enviar");
      expect(sent[0]?.reviewId).toBeNull();
      expect(capture).toHaveBeenCalledTimes(1);
    }));

  test("holding the microphone drafts on release, a tap stays open, lost capture and blur cancel", () =>
    overlay(async ({ host, get, input, select, click, key }) => {
      await select();
      const clips: string[] = [];
      host.pointerTranscribe = async () => {
        clips.push("draft");
        return { text: "Clique em Aplicar.", channelId: "channel" };
      };
      const dock = get<HTMLElement>(".pt-dock");
      dock.setPointerCapture = () => {};
      const pointer = async (type: string, time: number, id = 1, clientX = 0) => {
        const event = new window.MouseEvent(type, { bubbles: true, button: 0, clientX });
        Object.defineProperties(event, {
          timeStamp: { value: time },
          isPrimary: { value: true },
          pointerId: { value: id },
        });
        const target = type === "pointerdown" ? get(".pt-mic") : dock;
        await act(async () => {
          target.dispatchEvent(event);
        });
      };
      await pointer("pointerdown", 10);
      await pointer("pointerup", 100);
      expect(get(".pt-voice").textContent).toContain("Ouvindo");
      await click("Cancelar ditado");
      await pointer("pointerdown", 120);
      await pointer("pointerup", 160, 1, -100);
      expect(input().value).toBe("");
      await pointer("pointerdown", 200);
      await pointer("lostpointercapture", 800);
      await pointer("pointerdown", 900);
      await act(async () => {
        window.dispatchEvent(new window.Event("blur"));
      });
      await pointer("pointerdown", 1200);
      await key("Escape");
      await pointer("pointerup", 1800);
      expect(clips).toHaveLength(0);
      await pointer("pointerdown", 2000);
      await pointer("pointerup", 2500, 2);
      expect(clips).toHaveLength(0);
      await pointer("pointerup", 2600);
      expect(input().value).toBe("Clique em Aplicar.");
      expect(input().selectionStart).toBe(input().value.length);
      expect(clips).toHaveLength(1);
    }));

  test("Escape cancels drawing or voice first, and a failed send keeps the draft and pin", () =>
    overlay(async ({ host, get, select, mouse, key, input, click, type }) => {
      const sent: PointerAskInput[] = [];
      host.pointerAsk = async (request) => {
        sent.push(request);
        throw new Error("offline");
      };
      await mouse("mousedown", 120, 80);
      await mouse("mousemove", 32, 12);
      expect(get(".pt-tag").textContent).toContain("88 × 68");
      await key("Escape");
      await mouse("mouseup", 32, 12);
      await select();
      await type("Olhe isso");
      await click("Ditar por voz");
      await key("Escape");
      expect(input().value).toBe("Olhe isso");
      await click("Ditar por voz");
      await click("Parar e transcrever");
      const draft = input().value;
      expect(draft).toContain("Olhe isso Me resume");
      await key("Enter", {}, input());
      expect(sent).toHaveLength(1);
      expect(get('[role="alert"]').textContent).toContain("enviar");
      expect(input().value).toBe(draft);
      expect(document.activeElement).toBe(input());
      expect(get(".pt-pin").textContent).toContain(code.app);
    }));

  test("live voice never shares automatically, toggles the actual mic and releases it on Escape", async () => {
    const decisions: string[] = [];
    const microphone: boolean[] = [];
    let pointReady = false;
    const pollModes: (string | undefined)[] = [];
    const transcription = Promise.withResolvers<void>();
    const background = Promise.withResolvers<void>();
    const lateFallback = Promise.withResolvers<void>();
    let clickReady = false;
    let outcome: { token: string; status: "sent" | "unconfirmed" } | undefined;
    let stops = 0;
    let ends = 0;
    const sent: ScreenHitTarget[][] = [];
    const focused: string[] = [];
    const commands: string[] = [];
    let requestId = "";
    const track = { enabled: true, stop: () => stops++ };
    const mic = { getTracks: () => [track], getAudioTracks: () => [track] };
    const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    const context = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => mic } });
    Object.defineProperty(globalThis, "AudioContext", {
      configurable: true,
      value: class {
        createAnalyser() {
          return { getFloatTimeDomainData() {} };
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        async close() {}
      },
    });
    let emit: Parameters<typeof legs.openVoiceLeg>[2]["event"];
    const leg = spyOn(legs, "openVoiceLeg").mockImplementation(async (input, start, handlers) => {
      emit = handlers.event;
      await input;
      const session = await start({ transports: ["relay"] });
      handlers.event?.({ type: "session.started" });
      handlers.event?.({ type: "session.input_transcript.delta", delta: "Compare" });
      return {
        session,
        hear: (on: boolean) => {
          microphone.push(on);
        },
        close: async (end: (sessionId: string) => Promise<void>) => end("voice"),
      } as legs.VoiceLeg;
    });
    try {
      await overlay(
        async ({ click, get, key, select, container, host, type }) => {
          await select();
          await click("Conversar por voz");
          expect(get(".pt-live").textContent).toContain("Compare");
          await act(async () => {
            emit?.({ type: "session.output_transcript.delta", delta: "Às " });
            emit?.({ type: "session.input_transcript.delta", delta: "Compare a agenda" });
            emit?.({ type: "session.output_transcript.delta", delta: "nove." });
          });
          expect(get(".pt-live__caption strong").textContent).toBe("Doug");
          expect(get(".pt-live__lines").textContent).toBe("Às nove.");
          await act(async () => {
            emit?.({ type: "session.speech.started" });
            emit?.({ type: "session.input_transcript.delta", delta: "E amanhã?" });
          });
          expect(get(".pt-live__caption strong").textContent).toBe("Você");
          expect(get(".pt-live__lines").textContent).toBe("E amanhã?");
          expect(container.querySelector(".pt-header")).toBeNull();
          expect(get(".pt-live__face .pt-wave").querySelectorAll("path")).toHaveLength(1);
          expect(get('.pt-live button[aria-label="Apontar"]').getAttribute("title")).toBe("Apontar na tela");
          expect(get(".pt-live__face .db-face--logo").classList.contains("db-face--idle")).toBe(true);
          expect(get(".ac-voice-halo").getAttribute("data-active")).toBe("true");
          expect(sent).toHaveLength(0);
          await click("Desligar microfone");
          expect(get(".pt-live__face .db-face--logo").classList.contains("db-face--sleeping")).toBe(true);
          expect(track.enabled).toBe(false);
          expect(microphone).toEqual([false]);
          await click("Ligar microfone");
          expect(track.enabled).toBe(true);
          expect(microphone).toEqual([false, true]);
          expect(get(".pt-console .pt-context__preview bdi").textContent).toBe("VS Code");
          await click("Conferir texto 1 · VS Code");
          expect(get(".pt-context__text").textContent).toContain("A line outside a cropped area");
          expect(get(".pt-context__text strong").textContent).toBe("TypeError");
          expect(sent).toEqual([]);
          await click("Ocultar texto 1 · VS Code");
          expect(container.querySelector(".pt-context__text")).toBeNull();
          await click("Fixar VS Code");
          expect(focused).toEqual(["VS Code"]);
          expect(sent).toEqual([]);
          expect(get(".pt-live__focus").textContent).toContain("VS Code");
          const preview = { type: "session.point.caption", delta: "Aponte para Aplicar." };
          await act(async () => {
            emit?.({ type: "session.speech.started" });
            emit?.(preview);
          });
          expect(get(".pt-live__lines").textContent).toBe(preview.delta);
          expect(commands).toHaveLength(0);
          await act(async () => emit?.({ type: "session.point.cancelled" }));
          expect(container.textContent).not.toContain(preview.delta);
          await act(async () => {
            emit?.(preview);
            emit?.({ type: "session.input_transcript.delta", delta: "Aponte para " });
            emit?.({ type: "session.input_transcript.delta", delta: "Cancelar." });
            emit?.({ type: "session.point.cancelled" });
          });
          expect(get(".pt-live__lines").textContent).toBe("Aponte para Cancelar.");
          await act(async () => {
            emit?.({ type: "session.speech.started" });
            emit?.({ type: "session.input_transcript.delta", delta: "Aponte para o botão Aplicar-se e clicar." });
            emit?.({ type: "session.command.ambiguous", delta: "Click Send" });
          });
          expect(get("[data-suggestion] bdi").textContent).toBe("Aplicar");
          await act(async () => get("[data-suggestion] fieldset button").click());
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("Aponte para Aplicar");
          expect(commands).toHaveLength(0);
          await key("Escape");
          expect(container.querySelector("[data-suggestion]")).toBeNull();
          expect(track.enabled).toBe(true);
          const panel = get(".pt-console");
          panel.setPointerCapture = () => {};
          const bolt = async (type: string, pointerId = 7) => {
            const event = new window.MouseEvent(type, { bubbles: true, button: 0 });
            Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: pointerId } });
            await act(async () => {
              const target = type === "pointerdown" ? get('[aria-label="Comando rápido"]') : panel;
              target.dispatchEvent(event);
            });
          };
          await bolt("pointerdown");
          await bolt("pointerup");
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("");
          await click("Escrever “Aponte para”");
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("Aponte para ");
          expect(get<HTMLButtonElement>(".pt-command [type=submit]").disabled).toBe(true);
          await click("Escrever “Clique em”");
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("Clique em ");
          expect(commands).toHaveLength(0);
          await key("Escape");
          await bolt("pointerdown");
          await bolt("lostpointercapture");
          expect(container.querySelector(".pt-command")).toBeNull();
          expect(track.enabled).toBe(true);
          await bolt("pointerdown");
          await act(async () => {
            await Bun.sleep(350);
          });
          await bolt("pointerup", 9);
          expect(get(".pt-command header [role=status]").textContent).toContain("Solte para revisar");
          expect(get(".pt-command__audio canvas").classList.contains("pt-dictation-wave")).toBe(true);
          expect(container.querySelector(".pt-command textarea, .pt-command [type=submit]")).toBeNull();
          await bolt("pointerup");
          expect(get(".pt-command__audio").textContent).toContain("Transcrevendo");
          expect(container.querySelector(".pt-command .pt-dictation-wave, .pt-command [type=submit]")).toBeNull();
          expect(track.enabled).toBe(false);
          await act(async () => transcription.resolve());
          expect(container.querySelector(".pt-command__audio")).toBeNull();
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("Clique em Aplicar.");
          expect(track.enabled).toBe(false);
          expect(commands).toEqual([]);
          await type("Clique em Aplicar. Não clique!");
          await click("Preparar");
          expect(get(".pt-command [role=alert]").textContent).toBe("Nenhuma ação solicitada. Revise o comando.");
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("Clique em Aplicar. Não clique!");
          expect(container.querySelector(".pt-confirm, .pt-action-notice")).toBeNull();
          expect(track.enabled).toBe(false);
          await key("Escape");
          expect(track.enabled).toBe(true);
          await click("Comando rápido");
          expect(track.enabled).toBe(false);
          await click("Ditar comando");
          expect(get(".pt-command header [role=status]").textContent).toContain("Gravando comando");
          await click("Concluir ditado");
          expect((get(".pt-command textarea") as HTMLTextAreaElement).value).toBe("Clique em Aplicar.");
          expect(commands).toEqual([]);
          await click("Preparar");
          expect(commands).toEqual(["Clique em Aplicar."]);
          expect(get(".pt-action-notice").textContent).toContain("Localizando");
          expect(get<HTMLButtonElement>('[aria-label="Comando rápido"]').disabled).toBe(true);
          await act(async () => emit?.({ type: "session.command.unavailable", requestId: crypto.randomUUID() }));
          expect(get(".pt-action-notice").textContent).toContain("Localizando");
          // A lost push and a stalled background chat read must not delay the first card lookup.
          const beforeFallback = pollModes.length;
          await act(async () => Bun.sleep(220));
          expect(pollModes.slice(beforeFallback)).toEqual(["point"]);
          expect(commands).toEqual(["Clique em Aplicar."]);
          expect(decisions).toEqual([]);
          await act(async () => emit?.({ type: "session.command.unavailable", requestId, text: "untrusted" }));
          expect(get(".pt-action-notice").textContent).toContain("Confira o nome");
          expect(get(".pt-action-notice").textContent).not.toContain("untrusted");
          expect(get<HTMLButtonElement>('[aria-label="Comando rápido"]').disabled).toBe(false);
          expect(track.enabled).toBe(true);
          await act(async () => get<HTMLButtonElement>(".pt-action-notice button").click());
          expect(get<HTMLTextAreaElement>(".pt-command textarea").value).toBe("Clique em Aplicar.");
          expect(commands).toEqual(["Clique em Aplicar."]);
          expect(track.enabled).toBe(false);
          await key("Escape");
          expect(container.querySelector(".pt-action-notice")).toBeNull();
          await click("Desligar microfone");
          await click("Comando rápido");
          await click("Ditar comando");
          const recorder = get(".pt-command");
          pointReady = true;
          await act(async () => emit?.({ type: "session.point.changed" }));
          expect(get(".pt-command")).toBe(recorder);
          expect(container.querySelector(".pt-confirm")).toBeNull();
          expect(decisions).toEqual([]);
          await key("Escape");
          expect(container.querySelector(".pt-command")).toBeNull();
          expect(get(".pt-console .pt-confirm").textContent).toContain("Assunto");
          await act(async () => lateFallback.resolve());
          expect(get(".pt-console .pt-confirm").textContent).toContain("Assunto");
          pointReady = false;
          await act(async () => emit?.({ type: "session.point.changed" }));
          expect(container.querySelector(".pt-confirm")).toBeNull();
          expect(track.enabled).toBe(false);
          await click("Ligar microfone");
          await click("Desafixar app");
          expect(sent.pop()).toEqual([]);
          expect(container.querySelector(".pt-live__focus")).toBeNull();
          expect(container.querySelector(".pt-pins")).toBeNull();
          const hit = host.pointerHit;
          host.pointerHit = async () => ({ ...code, selection: "Só este trecho", surroundingText: "private" });
          await click("Apontar");
          await select();
          await click("Conferir texto 1 · VS Code");
          expect(get(".pt-context__text").textContent).toBe("Só este trecho");
          expect(get(".pt-context").textContent).not.toContain("TypeError");
          expect(get(".pt-context").textContent).not.toContain("private");
          await click("Remover 1 · VS Code");
          expect(sent).toEqual([]);
          host.pointerHit = hit;
          await click("Apontar");
          await select();
          await act(async () =>
            [...container.querySelectorAll("button")].find((item) => item.textContent === "Usar texto")?.click(),
          );
          expect(sent).toEqual([[code]]);
          expect(get(".pt-console .pt-live__focus[data-shared]").getAttribute("title")).toBe("Conferir texto em uso");
          expect(get(".pt-console .pt-live__focus[data-shared]").textContent).toContain("Texto em uso");
          expect(container.querySelector(".pt-context")).toBeNull();
          await click("Retirar texto");
          expect(sent[1]).toEqual([]);
          expect(container.querySelector(".pt-context")).toBeNull();
          const second = { ...design, selection: "Somente a legenda" };
          host.pointerHit = async (x) => (x < 340 ? code : second);
          await click("Apontar");
          await select(120, 120, true);
          await select(390);
          await act(async () =>
            [...container.querySelectorAll("button")].find((item) => item.textContent === "Usar texto")?.click(),
          );
          expect(sent[2]).toEqual([code, second]);
          expect(get(".pt-live__shared").textContent).toContain("2 trechos");
          host.pointerHit = async () => ({ ...design, selection: "rascunho secreto" });
          await click("Apontar");
          await select(390);
          await click("Conferir texto em uso");
          await click("Conferir texto 2 · Figma");
          expect(get(".pt-context__text").textContent).toBe("Somente a legenda");
          expect(sent.length).toBe(3);
          await click("Remover 1 · VS Code");
          expect(sent[3]).toEqual([second]);
          expect(get(".pt-live__shared").textContent).toContain("Texto em uso");
          expect(track.enabled).toBe(true);
          await click("Voltar à chamada");
          await click("Conferir texto 1 · Figma");
          expect(get(".pt-context__text").textContent).toBe("rascunho secreto");
          await click("Retirar texto");
          expect(sent.slice(4)).toEqual([[]]);
          await click("Remover 1 · Figma");
          host.pointerHit = hit;
          expect(container.querySelector(".pt-confirm")).toBeNull();
          pointReady = true;
          await act(async () => emit?.({ type: "session.point.changed", label: "untrusted label" }));
          expect(pollModes).toContain("voice");
          expect(pollModes.at(-1)).toBe("point");
          expect(get(".pt-confirm").textContent).toContain("Editor");
          await act(async () => background.resolve());
          expect(get(".pt-confirm").textContent).toContain("Editor");
          expect(get(".pt-confirm__target > bdi").textContent).toBe("Assunto");
          expect(get(".pt-confirm__target span").textContent).toBe("Campo de texto · Editor · Laptop");
          expect(get(".pt-console .pt-live__status strong").textContent).toContain("Apontar sem clicar?");
          expect(get(".pt-console .pt-confirm")).toBeTruthy();
          expect(container.querySelector('[aria-label="Apontar"]')).toBeNull();
          await click("Desligar microfone");
          expect(track.enabled).toBe(false);
          await click("Ligar microfone");
          expect(track.enabled).toBe(true);
          expect(get(".pt-confirm").textContent).not.toContain("untrusted label");
          expect(decisions).toEqual([]);
          await act(async () => get<HTMLButtonElement>(".pt-confirm button:last-child").click());
          expect(decisions).toEqual(["only-once:approve"]);
          expect(container.querySelector(".pt-confirm")).toBeNull();
          expect(get(".pt-action-notice").textContent).toContain("Aguardando");
          outcome = { token: "other", status: "sent" };
          await act(async () => emit?.({ type: "session.point.changed" }));
          expect(get(".pt-action-notice").textContent).toContain("Aguardando");
          outcome = { token: "only-once", status: "sent" };
          await act(async () => emit?.({ type: "session.point.changed" }));
          expect(get(".pt-action-notice").textContent).toContain("Apontei sem clicar");
          expect(get(".pt-action-notice bdi").textContent).toBe("Assunto");
          clickReady = true;
          await act(async () => emit?.({ type: "session.point.changed" }));
          expect(get(".pt-confirm__target").textContent).toContain("Aplicar");
          expect(get(".pt-confirm__target").textContent).toContain("Editor · Laptop");
          expect(get(".pt-confirm button:last-child").textContent).toContain("Clicar uma vez");
          await act(async () => get<HTMLButtonElement>(".pt-confirm button:last-child").click());
          expect(decisions).toEqual(["only-once:approve", "click:another:approve"]);
          expect(container.querySelector(".pt-confirm")).toBeNull();
          expect(get(".pt-action-notice").textContent).toContain("Aguardando");
          outcome = { token: "another", status: "unconfirmed" };
          await act(async () => emit?.({ type: "session.point.changed" }));
          expect(get(".pt-action-notice").textContent).toContain("Sem confirmação");
          expect(ends).toBe(0);
          await key("Escape");
          expect(ends).toBe(1);
          expect(stops).toBe(1);
          expect(container.querySelector(".pt-live")).toBeNull();
          expect(get(".pt-control-history").textContent).toContain("Pedido de clique");
          expect(get(".pt-control-history bdi").textContent).toBe("Aplicar");
          expect(container.querySelector(".pt-control-history button")).toBeNull();
          expect(container.textContent).not.toContain("Approval request");
        },
        (host) => {
          host.pointerPoll = async (...args) => {
            pollModes.push(args[5]);
            if (args[5] === "point" && !pointReady && pollModes.filter((mode) => mode === "point").length === 1) {
              await lateFallback.promise;
              return { messages: [], working: false, statusText: null };
            }
            if (args[5] === "voice" && !pointReady) {
              await background.promise;
              return { messages: [], working: false, statusText: null };
            }
            return {
              outcome,
              messages: [
                {
                  id: "record",
                  authorType: "agent",
                  authorId: "doug",
                  authorName: "Doug",
                  createdAt: new Date().toISOString(),
                  body: "Approval request",
                  control: { action: "click", label: 'Laptop · Editor · button "Aplicar"' },
                },
              ],
              working: false,
              statusText: null,
              point:
                clickReady && decisions.length === 1
                  ? {
                      token: "another",
                      label: "Aplicar",
                      click: { app: "Editor", button: "Aplicar", computer: "Laptop" },
                      until: Date.now() + 60000,
                    }
                  : !pointReady || decisions.length
                    ? undefined
                    : { token: "only-once", label: 'Laptop · Editor · textbox "Assunto"', until: Date.now() + 60000 },
            };
          };
          host.pointerDecideClick = async (token, decision) => {
            decisions.push(`click:${token}:${decision}`);
          };
          host.pointerDecidePoint = async (token, decision) => {
            decisions.push(`${token}:${decision}`);
          };
          host.pointerLiveStart = async () => ({
            channelId: "dm",
            session: {
              transport: "relay",
              id: "voice",
              path: "/api/live-voice/relay",
              ticket: "single",
              sampleRate: 24000,
              voice: "test",
              maxSeconds: 30,
              minSeconds: 1,
            },
          });
          host.pointerLiveEnd = async () => {
            ends++;
          };
          host.pointerTranscribe = async () => {
            await transcription.promise;
            return { text: "Clique em Aplicar.", channelId: "channel" };
          };
          host.pointerLiveCommand = async (input) => {
            expect(input.focusApp).toBe("VS Code");
            expect(input.sessionId).toBe("voice");
            if (input.text === "Clique em Aplicar. Não clique!") return false;
            commands.push(input.text);
            requestId = input.requestId;
            return true;
          };
          host.pointerLiveScreen = async ({ sessionId, focusApp }, pins) => {
            expect(sessionId).toBe("voice");
            if (focusApp) {
              expect(pins).toHaveLength(0);
              focused.push(focusApp);
              return;
            }
            sent.push(pins);
          };
        },
      );
    } finally {
      leg.mockRestore();
      if (original) Object.defineProperty(navigator, "mediaDevices", original);
      else Reflect.deleteProperty(navigator, "mediaDevices");
      if (context) Object.defineProperty(globalThis, "AudioContext", context);
      else Reflect.deleteProperty(globalThis, "AudioContext");
    }
  });

  test.each(["escape", "disconnect", "button", "unpinned"])(
    "automatic mode acts once on matching spoken cards and stops on %s",
    async (exit) => {
      let stops = 0;
      const track = { enabled: true, stop: () => stops++ };
      const mic = { getTracks: () => [track], getAudioTracks: () => [track] };
      const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
      const context = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: { getUserMedia: async () => mic },
      });
      Object.defineProperty(globalThis, "AudioContext", {
        configurable: true,
        value: class {
          createAnalyser() {
            return { getFloatTimeDomainData() {} };
          }
          createMediaStreamSource() {
            return { connect() {} };
          }
          async close() {}
        },
      });
      let emit: Parameters<typeof legs.openVoiceLeg>[2]["event"];
      let disconnect: Parameters<typeof legs.openVoiceLeg>[2]["closed"];
      const leg = spyOn(legs, "openVoiceLeg").mockImplementation(async (input, start, handlers) => {
        emit = handlers.event;
        disconnect = handlers.closed;
        await input;
        await start({ transports: ["relay"] });
        handlers.event?.({ type: "session.started" });
        handlers.event?.({ type: "session.input_transcript.delta", delta: "Compare" });
        return { close: async (end: (sessionId: string) => Promise<void>) => end("voice") } as legs.VoiceLeg;
      });
      const targetRequests: boolean[] = [];
      const actions: string[] = [];
      let holdRead: Promise<void> | undefined;
      let pointReads = 0;
      const apps: string[] = [];
      let macReview = false;
      let card:
        | {
            approvalId: string;
            token: string;
            label: string;
            until: number;
            click?: { computer: string; app: string; button: string };
          }
        | undefined;
      try {
        await overlay(
          async ({ get, key, select, click, input, host, type, container }) => {
            if (exit === "button") {
              await select();
              expect(input().value).toBe("");
              await click("CONTROLE");
              await until(() => document.querySelector(".pt-automatic button"));
            }
            expect(targetRequests).toEqual(exit === "button" ? [false] : [false, true]);
            const lines = host.platform === "mac" ? ".pt-dock .pt-live__lines" : ".pt-live__lines";
            expect(get(lines).textContent).toContain("Compare");
            if (host.platform === "mac") {
              expect(
                container.querySelector(".pt-live__caption, .pt-live__focus, .pt-live [aria-label=Apontar]"),
              ).toBeNull();
              expect(get(".pt-live__face").getAttribute("aria-description")).toContain("setas");
            }
            await act(async () => emit?.({ type: "session.input_transcript.delta", delta: " os arquivos" }));
            expect(get(lines).textContent).toContain("Compare os arquivos");
            if (exit === "unpinned") {
              expect(apps).toEqual([""]);
              await act(async () => get<HTMLButtonElement>(".pt-live__face").click());
              expect(get(".pt-companion__logo").getAttribute("data-mic")).toBe("true");
              expect(track.enabled).toBe(true);
              await click("Abrir Doug, microfone ligado");
              expect(apps).toEqual([""]);
              expect(get(".pt-automatic button").textContent).toBe("Parar automático");
              await click("Desligar microfone");
              expect(track.enabled).toBe(false);
              expect(get(".pt-automatic button").getAttribute("aria-label")).toBe("Encerrar chamada");
              await click("Ligar microfone");
              const open = spyOn(host, "pointerOpenSite").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
              const remote = spyOn(host, "pointerLiveCommand");
              await click("Comando rápido");
              expect(track.enabled).toBe(false);
              expect(get(".pt-command header bdi").textContent).toBe("Mac");
              expect(container.textContent).not.toContain("@mac-desktop");
              await type("Clique no botão");
              await click("Preparar");
              expect(get(".pt-command [role=alert]").textContent).toContain("Qual botão?");
              expect(open).not.toHaveBeenCalled();
              await type("Abra o Safari");
              await key("Enter", {}, input());
              expect(input().value).toBe("Abra o Safari");
              expect(open).toHaveBeenCalledWith("Abra o Safari", { sessionId: "voice", app: "@mac-desktop" });
              await type("Abra o YouTube");
              await click("Preparar");
              expect(open).toHaveBeenCalledTimes(2);
              expect(remote).not.toHaveBeenCalled();
              expect(track.enabled).toBe(true);
              await click("Comando rápido");
              await type("Veja os horários livres amanhã");
              await key("Enter", {}, input());
              expect(remote).toHaveBeenCalledTimes(1);
              const chat = spyOn(host, "pointerOpenChat");
              macReview = true;
              await act(async () => emit?.({ type: "session.point.changed" }));
              const reviewButton = Array.from(container.querySelectorAll("button")).find((b) =>
                b.textContent?.includes("Revisar ação"),
              );
              expect(reviewButton).toBeDefined();
              await act(async () => reviewButton?.click());
              expect(chat).toHaveBeenCalledTimes(1);
              expect(actions).toEqual([]);
              expect(track.enabled).toBe(true);
              await key("Escape");
              expect(stops).toBe(1);
              return;
            }
            expect(apps).toEqual(["VS Code"]);
            expect(get(".pt-automatic button").textContent).toBe("Parar automático");
            const command = async (button?: string, mismatch = false, interrupt = false, changed = true) => {
              const approvalId = crypto.randomUUID();
              card = {
                approvalId,
                token: approvalId,
                label: 'PC · VS Code · button "Search"',
                until: Date.now() + 60000,
                ...(button && { click: { computer: "PC", app: "VS Code", button } }),
              };
              await act(async () => {
                emit?.({ type: "session.speech.started" });
                emit?.({
                  type: "session.point.ready",
                  app: "VS Code",
                  approvalId: mismatch ? crypto.randomUUID() : approvalId,
                });
                if (interrupt) emit?.({ type: "session.point.cancelled" });
                if (changed) emit?.({ type: "session.point.changed" });
              });
            };
            await command(undefined, true);
            expect(actions).toEqual([]);
            await command(undefined, false, true);
            expect(actions).toEqual([]);
            if (exit === "escape") {
              // The ready signal races a previous authenticated read. A correction
              // during that read must still prevent the automatic decision.
              for (const race of ["cancel", "stale", "stall"]) {
                const cancel = race === "cancel";
                let release = () => {};
                holdRead = new Promise<void>((resolve) => {
                  release = resolve;
                });
                const before = pointReads;
                await act(async () => emit?.({ type: "session.point.changed" }));
                expect(pointReads).toBe(before + 1);
                await command(undefined, false, false, false);
                expect(actions).toEqual([]);
                if (cancel) await act(async () => emit?.({ type: "session.point.cancelled" }));
                // A stalled push must not hold a newer command until the network
                // timeout. A cancelled command must not start a speculative read.
                if (race !== "stale") {
                  await act(async () => Bun.sleep(160));
                  expect(actions).toEqual(cancel ? [] : ["point"]);
                }
                await act(async () => release());
                if (cancel) expect(pointReads).toBe(before + 1);
                expect(actions).toEqual(cancel ? [] : ["point"]);
                if (race === "stale") actions.length = 0;
              }
            } else {
              // A lost push should not leave the ready card waiting for a timer.
              await command(undefined, false, false, false);
            }
            expect(actions).toEqual(["point"]);
            await command("Pesquisar");
            expect(actions).toEqual(["point", "Pesquisar"]);
            if (exit === "disconnect") {
              await act(async () => disconnect?.("connection_lost"));
              expect(targetRequests).toEqual([false, true, false]);
              expect(stops).toBe(1);
              expect(get(".pt-error").textContent).toContain("A conexão caiu");
              await command();
              expect(actions).toEqual(["point", "Pesquisar"]);
              return;
            }
            await command("Excluir");
            expect(actions).toEqual(["point", "Pesquisar"]);
            await act(async () => get<HTMLButtonElement>(".pt-automatic button").click());
            await command();
            expect(actions).toEqual(["point", "Pesquisar"]);
            await key("Escape");
            expect(stops).toBe(1);
          },
          (host) => {
            // On a Mac the shortcut follows the whole desktop even over VS Code.
            if (exit === "disconnect" || exit === "escape") Object.assign(host, { platform: "windows" });
            const getTargets = host.pointerTargets.bind(host);
            host.pointerTargets = async (automatic = false) => {
              targetRequests.push(automatic);
              return { ...(await getTargets()), partial: automatic };
            };
            if (exit !== "button")
              host.onPointerOpen = (listener) => {
                listener({
                  mode: "automatic",
                  display: { x: 0, y: 0, width: 900, height: 600 },
                  cursor: { x: 120, y: 80 },
                });
                return () => {};
              };
            host.pointerLiveStart = async () => ({
              channelId: "dm",
              session: {
                transport: "relay",
                id: "voice",
                path: "/api/live-voice/relay",
                ticket: "test",
                sampleRate: 24000,
                voice: "test",
                maxSeconds: 30,
                minSeconds: 1,
              },
            });
            host.pointerLiveScreen = async ({ focusApp }, pins) => {
              expect(pins).toHaveLength(0);
              apps.push(focusApp ?? "");
            };
            host.pointerPoll = async (...args) => {
              const point = card;
              if (args[5] === "point") {
                pointReads++;
                const pending = holdRead;
                holdRead = undefined;
                if (pending) await pending;
              }
              return { messages: [], working: false, statusText: null, point, macReview };
            };
            host.pointerDecidePoint = async () => {
              actions.push("point");
              card = undefined;
            };
            host.pointerDecideClick = async () => {
              actions.push(card?.click?.button ?? "");
              card = undefined;
            };
          },
        );
      } finally {
        leg.mockRestore();
        if (original) Object.defineProperty(navigator, "mediaDevices", original);
        else Reflect.deleteProperty(navigator, "mediaDevices");
        if (context) Object.defineProperty(globalThis, "AudioContext", context);
        else Reflect.deleteProperty(globalThis, "AudioContext");
      }
    },
  );

  test("explicit typed site requests on Mac stay local even when cancelled", () =>
    overlay(
      async ({ host, type, click, input }) => {
        const ask = spyOn(host, "pointerAsk");
        const open = spyOn(host, "pointerOpenSite").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        await type("Abra o YouTube");
        await click("Enviar");
        expect(input().value).toBe("Abra o YouTube");
        await click("Enviar");
        expect(input().value).toBe("");
        expect(open).toHaveBeenCalledTimes(2);
        expect(ask).not.toHaveBeenCalled();
      },
      (host) => {
        host.onPointerOpen = (listener) => {
          listener({ mode: "quick", cursor: { x: 20, y: 20 }, display: { x: 0, y: 0, width: 900, height: 600 } });
          return () => {};
        };
      },
    ));

  test("quick mode recovers from an empty workspace, limits text and clears it on a new session", async () => {
    let open: ((payload: PointerOpenPayload) => void) | undefined;
    const payload: PointerOpenPayload = {
      mode: "quick",
      cursor: { x: 0, y: 0 },
      display: { x: 0, y: 0, width: 320, height: 680 },
    };
    await overlay(
      async ({ input, get, type, click }) => {
        expect(get('[role="alert"]').textContent).toContain("workspace");
        await click("Tentar de novo");
        await type("a".repeat(4001));
        expect(get<HTMLButtonElement>('[aria-label="Enviar"]').disabled).toBe(true);
        await type("🟢".repeat(4000));
        expect(get<HTMLButtonElement>('[aria-label="Enviar"]').disabled).toBe(false);
        await act(async () => open?.(payload));
        expect(input().value).toBe("");
      },
      (host) => {
        Object.assign(host, { fake: false });
        host.onPointerOpen = (listener) => {
          open = listener;
          listener(payload);
          return () => {
            open = undefined;
          };
        };
        const targets = host.pointerTargets;
        host.pointerTargets = async () => {
          host.pointerTargets = targets;
          return { ...(await targets()), workspaces: [] };
        };
      },
    );
  });
});
