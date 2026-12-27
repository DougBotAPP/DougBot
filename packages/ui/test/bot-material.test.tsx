/**
 * The look's material and the kit's free figures (docs/adr/doug-0083-bot-alive.md, addendum 2026-12-09): stored on the
 * look, read by the drawing, and kept at rest where a face may not move (the still portrait, never the flat SVG).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();
// A canvas that answers for 2D, as a browser's: happy-dom has none, and a face with no canvas is the SVG by design.
// WebGL stays absent, as on a processor-drawn screen.
let restoreCanvas = () => {};
beforeAll(() => {
  const canvasProto = Object.getPrototypeOf(document.createElement("canvas")) as {
    getContext: (kind: string) => unknown;
  };
  const real = canvasProto.getContext;
  canvasProto.getContext = (kind: string) => (kind === "2d" ? {} : null);
  resetCanDrawPortraits();
  restoreCanvas = () => {
    canvasProto.getContext = real;
    resetCanDrawPortraits();
  };
});
afterAll(() => restoreCanvas());

import { AGENT_FIGURES, AGENT_MATERIALS, normalizeAppearance, pickedLook } from "@dougbot/tokens/look";
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { FIGURAS_LIVRES as KIT_FIGURES } from "../src/brand/dougbot-avatares.js";
import { botDoAgente, lookDoBot } from "../src/brand/dougbot-time";
import { Avatar } from "../src/components/Avatar";
import { BotPortrait, portraitKey, resetBotPortraits, seedBotPortrait } from "../src/components/BotPortrait";
import { resetCanDrawPortraits } from "../src/person/PersonPortrait";

afterEach(() => {
  cleanup();
  resetBotPortraits();
  delete document.documentElement.dataset.desktop;
});

describe("a look's material and figure", () => {
  test("the figures offered are exactly the kit's free figures, the materials the kit's three", () => {
    expect([...AGENT_FIGURES].sort()).toEqual(KIT_FIGURES.map((f) => f.id).sort() as never);
    expect([...AGENT_MATERIALS]).toEqual(["vidro", "pelucia", "chapado"]);
  });

  test("only known values survive; a figure counts as a look picked by hand, a material alone does not", () => {
    expect(normalizeAppearance({ figure: "gato", material: "pelucia" })).toMatchObject({
      figure: "gato",
      material: "pelucia",
    });
    const odd = normalizeAppearance({ figure: "dragao", material: "ouro" });
    expect(odd.figure).toBeUndefined();
    expect(odd.material).toBeUndefined();
    expect(pickedLook({ figure: "gato" })).toBe(true);
    expect(pickedLook({ shape: "torre" })).toBe(true);
    expect(pickedLook({ material: "pelucia" })).toBe(false);
  });

  test("a figure draws the bot as picked; a material holds for a team's bot and a free one, never for the Doug", () => {
    const cat = botDoAgente({
      name: "Ana",
      look: { shape: "squircle", figure: "gato", color: "rose", material: "pelucia" },
    });
    expect(cat.figura).toBe("gato");
    expect(cat.forma).toBe("squircle");
    expect(cat.materialDoKit).toBe("pelucia");

    const rosa = botDoAgente({ name: "Rosa", handle: "rosa", look: { material: "chapado" } });
    expect(rosa.bot).toBe("rosa");
    expect(rosa.materialDoKit).toBe("chapado");

    expect(botDoAgente({ name: "Livre", handle: "livre", look: { material: "pelucia" } }).materialDoKit).toBe(
      "pelucia",
    );
    expect(botDoAgente({ name: "Doug", handle: "doug", look: { material: "pelucia" } })).toEqual({ bot: "doug" });
  });

  test("the picker starts from the figure an agent already has", () => {
    const start = lookDoBot({ name: "clara", handle: "clara", role: "Agenda e lembretes" });
    expect(start.figure).toBe("calendario");
  });
});

describe("a face at rest keeps its material (BotPortrait)", () => {
  test("the desktop app at rest draws the kit's still picture, never the flat SVG once it is ready", () => {
    document.documentElement.dataset.desktop = "mac";
    const bot = botDoAgente({ name: "Rosa", handle: "rosa" });
    // happy-dom draws nothing: the picture the kit would make is put in place, as a page that already drew it.
    const key = portraitKey(bot, { estado: "ok", px: 36, fundo: "escuro", material: "vidro", dpr: 1 });
    seedBotPortrait(key, { src: "data:image/png;base64,AAAA", left: -4, top: -4, width: 44, height: 44 });
    const view = render(createElement(Avatar, { kind: "agent", name: "Rosa", who: { name: "Rosa", handle: "rosa" } }));
    const still = view.container.querySelector(".ac-bot--retrato");
    expect(still).toBeTruthy();
    expect(view.container.querySelectorAll("canvas").length).toBe(0);
    const img = view.container.querySelector(".ac-bot__retrato > img");
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
  });

  test("small working faces and explicitly still portraits skip the WebGL probe", () => {
    const proto = Object.getPrototypeOf(document.createElement("canvas"));
    const original = proto.getContext;
    let probes = 0;
    proto.getContext = function (kind: string) {
      if (kind === "webgl2") probes++;
      return original.call(this, kind);
    };
    try {
      const view = render(
        <>
          <Avatar kind="agent" name="Rosa" size="sm" estado="trabalhando" />
          <Avatar kind="agent" name="Rosa" size="md" estado="pensando" />
          <Avatar kind="agent" name="Rosa" size="xl" estado="trabalhando" parado />
        </>,
      );
      expect(view.container.querySelectorAll(".ac-bot--retrato").length).toBe(3);
      expect(probes).toBe(0);
    } finally {
      proto.getContext = original;
    }
  });

  test("a face takes the picture of its own size, never a larger one another face left ready", () => {
    const bot = botDoAgente({ name: "Rosa", handle: "rosa" });
    const at = (px: number) =>
      portraitKey(bot, { estado: "ok", px, fundo: "escuro", material: "vidro", dpr: window.devicePixelRatio || 1 });
    // The header's face of 36 was drawn first; the message's box is 24 (its picture drew over the gap to the bubble).
    seedBotPortrait(at(36), { src: "data:image/png;base64,BIG", left: -9, top: -9, width: 54, height: 54 });
    seedBotPortrait(at(24), { src: "data:image/png;base64,SMALL", left: -6, top: -6, width: 36, height: 36 });
    const observer = globalThis.ResizeObserver;
    Reflect.deleteProperty(globalThis, "ResizeObserver");
    const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 24 });
    try {
      const view = render(createElement(BotPortrait, { bot }));
      const img = view.container.querySelector<HTMLImageElement>(".ac-bot__retrato > img");
      expect(img?.getAttribute("src")).toBe("data:image/png;base64,SMALL");
      // Laid in shares of its box, so a box that changes size scales it.
      expect([img?.style.left, img?.style.top, img?.style.width, img?.style.height]).toEqual([
        "-25%",
        "-25%",
        "150%",
        "150%",
      ]);
    } finally {
      globalThis.ResizeObserver = observer;
      if (own) Object.defineProperty(HTMLElement.prototype, "clientWidth", own);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });

  test("mounting a row of portraits lets the observer size them without synchronous layout", () => {
    const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    let reads = 0;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        reads++;
        return 36;
      },
    });
    try {
      render(
        <div>
          <BotPortrait bot={{ bot: "sony" }} />
          <BotPortrait bot={{ bot: "rosa" }} />
        </div>,
      );
      expect(reads).toBe(0);
    } finally {
      if (own) Object.defineProperty(HTMLElement.prototype, "clientWidth", own);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });

  test("until the picture is drawn (or where the kit can't draw) the face is the same figure in SVG", () => {
    const view = render(createElement(BotPortrait, { bot: { bot: "sony" } }));
    expect(view.container.querySelector(".ac-bot--retrato .ac-bot")).toBeTruthy();
    expect(view.container.querySelector(".ac-bot__retrato")).toBeNull();
  });

  test("a different material is a different picture", () => {
    const bot = botDoAgente({ name: "Rosa", handle: "rosa" });
    const o = { estado: "ok" as const, px: 36, fundo: "escuro" as const, dpr: 2 };
    expect(portraitKey(bot, { ...o, material: "vidro" })).not.toBe(portraitKey(bot, { ...o, material: "pelucia" }));
  });

  test("staticSvg skips still portrait caching and always draws the light SVG face", () => {
    const bot = botDoAgente({ name: "Rosa", handle: "rosa" });
    const key = portraitKey(bot, { estado: "ok", px: 36, fundo: "escuro", material: "vidro", dpr: 1 });
    seedBotPortrait(key, { src: "data:image/png;base64,AAAA", left: -4, top: -4, width: 44, height: 44 });
    const view = render(
      createElement(Avatar, { kind: "agent", name: "Rosa", who: { name: "Rosa", handle: "rosa" }, staticSvg: true }),
    );
    expect(view.container.querySelector(".ac-bot__retrato")).toBeNull();
    expect(view.container.querySelectorAll("canvas").length).toBe(0);
    const img = view.container.querySelector(".ac-bot .ac-bot__img");
    expect(img).toBeTruthy();
    expect(img?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  });

  test("resetBotPortraits revokes any blob: object URLs held in the portrait cache", () => {
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      const bot = botDoAgente({ name: "Rosa", handle: "rosa" });
      const key = portraitKey(bot, { estado: "ok", px: 36, fundo: "escuro", material: "vidro", dpr: 1 });
      seedBotPortrait(key, { src: "blob:https://app.example/123", left: 0, top: 0, width: 36, height: 36 });
      resetBotPortraits();
      expect(revoked).toEqual(["blob:https://app.example/123"]);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("seedBotPortrait evicts oldest LRU entry at cap instead of clearing the entire cache", () => {
    resetBotPortraits();
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      const bot = botDoAgente({ name: "Rosa", handle: "rosa" });
      for (let i = 0; i < 301; i++) {
        const key = `${portraitKey(bot, { estado: "ok", px: 36 + i, fundo: "escuro", material: "vidro", dpr: 1 })}`;
        seedBotPortrait(key, { src: `blob:https://app.example/${i}`, left: 0, top: 0, width: 36, height: 36 });
      }
      expect(revoked).toHaveLength(32);
      expect(revoked[0]).toBe("blob:https://app.example/0");
      expect(revoked[31]).toBe("blob:https://app.example/31");
    } finally {
      resetBotPortraits();
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("Avatar and BotVivo enforce desktop stillOnly, Windows WARP detection, and tierSettled guards", async () => {
    const avatarSrc = await Bun.file(new URL("../src/components/Avatar.tsx", import.meta.url).pathname).text();
    const botVivoSrc = await Bun.file(new URL("../src/components/BotVivo.tsx", import.meta.url).pathname).text();
    expect(avatarSrc).toContain('vivo === "pedindo"');
    expect(avatarSrc).toMatch(/microsoft basic\|warp/i);
    expect(botVivoSrc).toContain("tierSettled");
    expect(botVivoSrc).toContain("seguir");
  });
});
