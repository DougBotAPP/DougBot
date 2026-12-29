import { afterEach, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { addLiveBrain } from "../src/brain/live";
import * as kit from "../src/brand/bot-kit";
import { resetAvatarMotion } from "../src/components/avatar-motion";
import { BotPortrait, portraitKey, resetBotPortraits, seedBotPortrait } from "../src/components/BotPortrait";
import { drawLiveComputer } from "../src/computer/live";
import { COMPUTER_ART, COMPUTER_KINDS, COMPUTER_STATES, PHONE_KINDS } from "../src/computer/portrait.js";
import { switchTheme } from "../src/theme";

afterEach(() => {
  cleanup();
  resetBotPortraits();
});
test("734831746d: cache hits use the measured box and every dimension stays relative after a resize", () => {
  const observer = globalThis.ResizeObserver;
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const bot = { bot: "rosa" } as const;
  const fundo = document.documentElement.dataset.theme === "light" ? "claro" : "escuro";
  const sizes = [16, 24, 36, 48, 64];
  let actual = 0;
  Reflect.deleteProperty(globalThis, "ResizeObserver");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => actual });
  try {
    for (const px of sizes) {
      const key = portraitKey(bot, { estado: "ok", px, fundo, material: "vidro", dpr: window.devicePixelRatio || 1 });
      seedBotPortrait(key, { src: `/test-${px}.png`, width: 1.5 * px, height: px, left: -px / 4, top: px / 8 });
    }
    for (const guess of sizes)
      for (const px of sizes) {
        actual = px;
        const view = render(<BotPortrait bot={bot} guess={guess} />);
        const img = view.container.querySelector("img");
        expect(img?.getAttribute("src")).toBe(`/test-${px}.png`);
        expect([img?.style.left, img?.style.top, img?.style.width, img?.style.height]).toEqual([
          "-25%",
          "12.5%",
          "150%",
          "100%",
        ]);
        view.unmount();
      }
  } finally {
    globalThis.ResizeObserver = observer;
    if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  }
});

test("9c16be2fd2 b819cdcf4d: offline screens keep contrast and live devices never paint outside the cropped box", () => {
  const canvas = document.createElement("canvas");
  const ink = new Map<string, string>();
  let dx = 0;
  const ctx = {
    fillStyle: "",
    setTransform(_a: number, _b: number, _c: number, _d: number, x: number) {
      dx = x;
    },
    clearRect(x: number, y: number, w: number, h: number) {
      if (w === 48 && h === 48) ink.clear();
      else ink.delete(`${x + dx}:${y}`);
    },
    fillRect(x: number, y: number) {
      ink.set(`${x + dx}:${y}`, ctx.fillStyle);
    },
  };
  canvas.getContext = (() => ctx) as unknown as HTMLCanvasElement["getContext"];
  for (const kind of [...COMPUTER_KINDS, ...PHONE_KINDS])
    for (const state of COMPUTER_STATES)
      for (const theme of ["light", "dark"])
        for (const t of [0, 0.7, 1.2, 3.8]) {
          canvas.dataset.theme = theme;
          drawLiveComputer({ canvas, look: () => ({ kind, state }) }, t);
          const xs = [...ink.keys()].map((k) => Number(k.split(":")[0]));
          expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
          expect(Math.max(...xs)).toBeLessThan(COMPUTER_ART[kind][1]);
          if (kind !== "linux" && state === "offline") {
            const center = ink.get(`${24 + dx}:17`);
            expect(theme === "dark" ? ["#2a2a28", "#323230", "#3b3b38"] : ["#141413", "#1b1b1a", "#222220"]).toContain(
              center ?? "",
            );
          }
        }
});

test("73afd40f0c: each theme change redraws every mounted engine before a frame, including stationary ones", async () => {
  const root = document.documentElement;
  const previous = root.dataset.theme;
  const stop: (() => void)[] = [];
  let draws = 0;
  try {
    for (const kind of ["agent", "codex", "claude_code"] as const)
      for (const state of ["idle", "working", "off"] as const) {
        const canvas = document.createElement("canvas");
        canvas.getContext = (() => {
          draws++;
          return null;
        }) as HTMLCanvasElement["getContext"];
        stop.push(addLiveBrain({ canvas, look: () => ({ kind, state }) }));
      }
    while (stop.length) {
      const before = draws;
      switchTheme(root.dataset.theme === "dark" ? "light" : "dark");
      await Promise.resolve();
      expect(draws - before).toBe(stop.length);
      stop.pop()?.();
    }
  } finally {
    for (const end of stop) end();
    if (previous === undefined) delete root.dataset.theme;
    else root.dataset.theme = previous;
  }
});

test("failed, cancelled and shared portraits cannot block the next drawing", async () => {
  const undo: (() => void)[] = [];
  function replace(obj: object, key: string, value: unknown) {
    const old = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { configurable: true, value });
    undo.push(() => {
      if (old) Object.defineProperty(obj, key, old);
      else Reflect.deleteProperty(obj, key);
    });
  }
  const pending: FrameRequestCallback[] = [];
  const encoded: BlobCallback[] = [];
  const sizes: number[] = [];
  const mount = spyOn(kit, "montarAvatar").mockImplementation((host) => {
    const canvas = document.createElement("canvas");
    sizes.push(Number.parseInt(host.style.width, 10));
    host.append(canvas);
    return {
      atualizar() {},
      destruir() {
        canvas.remove();
      },
    };
  });
  let attempts = 0;
  const proto = Object.getPrototypeOf(document.createElement("canvas"));
  let width = 20;
  resetAvatarMotion();
  try {
    replace(globalThis, "requestAnimationFrame", (fn: FrameRequestCallback) => pending.push(fn) - 1);
    replace(globalThis, "IntersectionObserver", undefined);
    replace(globalThis, "ResizeObserver", undefined);
    const old = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
    undo.push(() => {
      if (old) Object.defineProperty(HTMLElement.prototype, "clientWidth", old);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    });
    replace(proto, "getContext", () => ({ clearRect() {}, drawImage() {} }));
    replace(proto, "toBlob", (fn: BlobCallback) => {
      if (++attempts === 1) throw new Error("encoding unavailable");
      encoded.push(fn);
    });
    let urls = 0;
    replace(URL, "createObjectURL", () => {
      if (++urls === 1) throw new Error("unsupported");
      return "blob:test-only";
    });
    const add = () => render(<BotPortrait bot={{ bot: "rosa" }} guess={width} />);
    const faces = [];
    for (width = 20; width <= 24; width++) faces.push(add());
    width = 24;
    const copy = add();
    await Bun.sleep(0);
    faces[1]?.unmount();
    let delivered = 0;
    for (let i = 0; i < 8; i++) {
      await act(async () => {
        for (const fn of pending.splice(0)) fn(i * 16);
        encoded.shift()?.(delivered++ === 0 ? null : new Blob());
      });
    }
    expect(sizes).toEqual([20, 22, 23, 24]);
    expect(attempts).toBe(4);
    for (const view of [faces.at(-1), copy])
      expect(view?.container.querySelector(".ac-bot__retrato img")?.getAttribute("src")).toBe("blob:test-only");
  } finally {
    cleanup();
    mount.mockRestore();
    resetBotPortraits();
    resetAvatarMotion();
    for (const fn of undo.reverse()) fn();
  }
});
