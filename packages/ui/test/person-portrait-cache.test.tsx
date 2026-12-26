import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { DEFAULT, randomPerson } from "../src/person/engine.js";
import {
  PersonPortrait,
  personPortraitCacheSize,
  resetCanDrawPortraits,
  resetPersonPortraits,
} from "../src/person/PersonPortrait";

let fillRects = 0;
let toDataUrlReturnsEmpty = false;
let restoreCanvas = () => {};

beforeAll(() => {
  const canvasProto = Object.getPrototypeOf(document.createElement("canvas")) as {
    getContext: (kind: string) => unknown;
    toDataURL: (type?: string) => string;
  };
  const origGetContext = canvasProto.getContext;
  const origToDataURL = canvasProto.toDataURL;
  canvasProto.getContext = (kind: string) =>
    kind === "2d"
      ? {
          fillStyle: "",
          fillRect() {
            fillRects += 1;
          },
        }
      : null;
  canvasProto.toDataURL = function (this: HTMLCanvasElement) {
    if (toDataUrlReturnsEmpty) return "";
    return `data:image/png;base64,MOCK_${this.width}x${this.height}_${fillRects}`;
  };
  resetCanDrawPortraits();
  restoreCanvas = () => {
    canvasProto.getContext = origGetContext;
    canvasProto.toDataURL = origToDataURL;
    resetCanDrawPortraits();
  };
});

afterAll(() => restoreCanvas());

afterEach(() => {
  cleanup();
  resetPersonPortraits();
  fillRects = 0;
  toDataUrlReturnsEmpty = false;
});

describe("PersonPortrait LRU cache", () => {
  test("200 instances of 10 unique recipes run 5,760 fillRects (not 115,200) and zero clientWidth reads when size is passed", () => {
    const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    let clientWidthReads = 0;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get() {
        clientWidthReads += 1;
        return 36;
      },
    });
    try {
      const recipes = Array.from({ length: 10 }, (_, i) => randomPerson(`portrait-seed-${i}`));
      const view = render(
        createElement(
          "div",
          null,
          Array.from({ length: 200 }, (_, i) =>
            createElement(PersonPortrait, { key: i, recipe: recipes[i % 10] ?? DEFAULT, size: "md" }),
          ),
        ),
      );
      expect(fillRects).toBe(10 * 24 * 24);
      expect(clientWidthReads).toBe(0);
      expect(personPortraitCacheSize()).toBe(10);
      const imgs = view.container.querySelectorAll("img.ac-portrait");
      expect(imgs.length).toBe(200);
      expect(imgs[0]?.getAttribute("data-loaded")).toBe("");
      expect(imgs[0]?.getAttribute("src")).toBe(imgs[10]?.getAttribute("src"));
      expect(view.container.querySelectorAll("canvas").length).toBe(0);
    } finally {
      if (own) Object.defineProperty(HTMLElement.prototype, "clientWidth", own);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
    }
  });

  test("equivalent recipes with different property order share one cache entry", () => {
    const a = { skin: "s3", hair: "wavy" };
    const b = { hair: "wavy", skin: "s3" };
    const view = render(
      createElement(
        "div",
        null,
        createElement(PersonPortrait, { recipe: a, size: "sm" }),
        createElement(PersonPortrait, { recipe: b, size: "sm" }),
      ),
    );
    expect(personPortraitCacheSize()).toBe(1);
    const imgs = view.container.querySelectorAll("img.ac-portrait");
    expect(imgs[0]?.getAttribute("src")).toBe(imgs[1]?.getAttribute("src"));
  });

  test("cache stays bounded with LRU eviction past capacity", () => {
    for (let i = 0; i < 310; i++) {
      render(createElement(PersonPortrait, { recipe: randomPerson(`evict-${i}`), size: "sm" }));
      cleanup();
    }
    expect(personPortraitCacheSize()).toBeLessThanOrEqual(256);
    expect(personPortraitCacheSize()).toBeGreaterThan(200);
  });

  test("falls back cleanly to <canvas> if toDataURL is unavailable and skips double draw on subsequent mounts", () => {
    toDataUrlReturnsEmpty = true;
    const view = render(createElement(PersonPortrait, { recipe: DEFAULT, size: "md" }));
    expect(view.container.querySelector("canvas.ac-portrait")).toBeTruthy();
    expect(view.container.querySelector("img.ac-portrait")).toBeNull();
    // Second mount skips offscreen encode attempt once toDataURL was detected unavailable.
    const beforeSecond = fillRects;
    render(createElement(PersonPortrait, { recipe: DEFAULT, size: "md" }));
    expect(fillRects - beforeSecond).toBe(24 * 24);
  });
});
