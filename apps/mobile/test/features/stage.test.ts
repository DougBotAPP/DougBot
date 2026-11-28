import { describe, expect, test } from "bun:test";
import {
  createStageStore,
  HEADER_MAX_SHARE,
  HEADER_MIN,
  headerBottom,
  LOGO_MIN,
  LOGO_SIDE,
  logoFrame,
  moodFace,
  STAGE_RADIUS,
  type StageRequest,
  sameRequest,
  stageEdge,
  stageMood,
} from "../../src/ui/stage/stage-logic";

const H = 844;
const TOP = 52;
const cover: StageRequest = { shape: { kind: "cover" }, mood: "idle" };
const header = (bottom: number): StageRequest => ({ shape: { kind: "header", bottom }, mood: "idle" });

describe("the stage's edge", () => {
  test("a cover's room is the whole screen; out of the camera's way it has none (the logo goes up and away)", () => {
    expect(stageEdge({ kind: "cover" }, H)).toBe(H + STAGE_RADIUS);
    expect(stageEdge({ kind: "clear" }, H)).toBe(0);
  });
  test("a header's edge is its bottom; nobody asking leaves it out of sight", () => {
    expect(stageEdge({ kind: "header", bottom: 300 }, H)).toBe(300);
    expect(stageEdge(null, H)).toBe(0);
  });
});

describe("a header takes the room the answer leaves", () => {
  test("the answer sits at the screen's bottom when it leaves room", () => {
    expect(headerBottom({ viewport: H, content: 560, top: TOP })).toBe(H - 560);
  });
  test("never taller than its share, however short the answer", () => {
    expect(headerBottom({ viewport: H, content: 120, top: TOP })).toBe(Math.round(H * HEADER_MAX_SHARE));
  });
  test("never shorter than the status bar and its least, however long the answer (the keyboard up)", () => {
    expect(headerBottom({ viewport: 480, content: 600, top: TOP })).toBe(TOP + HEADER_MIN);
  });
});

describe("his logo in its room", () => {
  test("on a cover: the launch's tile, in the middle of the screen, where the launch leaves it", () => {
    const f = logoFrame(H + STAGE_RADIUS, H, TOP);
    expect(f.scale).toBe(1);
    expect(f.opacity).toBe(1);
    expect(f.center).toBe(H / 2);
    expect(LOGO_SIDE).toBeCloseTo(93.75, 2);
  });
  test("smaller as the room shrinks, never under its least", () => {
    const tall = logoFrame(TOP + 220, H, TOP).scale;
    const short = logoFrame(TOP + 140, H, TOP).scale;
    expect(tall).toBeLessThan(1);
    expect(short).toBeLessThan(tall);
    expect(logoFrame(TOP + 20, H, TOP).scale).toBeCloseTo(LOGO_MIN / LOGO_SIDE, 5);
  });
  test("a little low under the status bar, and gone with no room", () => {
    expect(logoFrame(300, H, TOP).center).toBeGreaterThan(150);
    expect(logoFrame(TOP, H, TOP).opacity).toBe(0);
    expect(logoFrame(0, H, TOP).opacity).toBe(0);
  });
});

describe("the screens' faces on the stage", () => {
  test("each agent expression has its face", () => {
    expect(stageMood("closed", "idle")).toBe("sleeping");
    expect(stageMood("happy", "idle")).toBe("happy");
    expect(stageMood("wink", "idle")).toBe("wink");
    expect(stageMood("cross", "idle")).toBe("surprised");
  });
  test("a request out is him thinking; nothing is idle", () => {
    expect(stageMood(undefined, "run")).toBe("thinking");
    expect(stageMood(undefined, "idle")).toBe("idle");
    expect(stageMood(undefined, undefined)).toBe("idle");
  });
  test("an expression wins over the work", () => {
    expect(stageMood("happy", "run")).toBe("happy");
  });
  test("the camera's frame and the look down are his resting eyes, moved", () => {
    expect(moodFace("frame")).toBe("idle");
    expect(moodFace("down")).toBe("idle");
    expect(moodFace("happy")).toBe("happy");
  });
});

describe("who the stage listens to", () => {
  test("the latest screen among equals: a pushed screen over the one under it", () => {
    const store = createStageStore();
    store.set("sign-in", 1, header(400));
    store.set("scan", 1, { shape: { kind: "clear" }, mood: "frame" });
    expect(store.active()?.id).toBe("scan");
    store.remove("scan");
    expect(store.active()?.id).toBe("sign-in");
  });
  test("a screen changing its ask keeps its place in line", () => {
    const store = createStageStore();
    store.set("a", 1, header(400));
    store.set("b", 1, header(300));
    store.set("a", 1, header(350));
    expect(store.active()?.id).toBe("b");
  });
  test("a higher priority wins whatever came last", () => {
    const store = createStageStore();
    store.set("entering", 2, cover);
    store.set("screen", 1, header(400));
    expect(store.active()?.id).toBe("entering");
  });
  test("an unchanged ask tells nobody", () => {
    const store = createStageStore();
    let told = 0;
    store.subscribe(() => {
      told += 1;
    });
    store.set("a", 1, header(400));
    store.set("a", 1, header(400));
    expect(told).toBe(1);
  });
  test("with nobody left it keeps the last ask a moment, then lets go", async () => {
    const store = createStageStore();
    store.set("a", 1, header(400));
    store.remove("a");
    expect(store.active()?.id).toBe("a");
    await new Promise((r) => setTimeout(r, 260));
    expect(store.active()).toBeNull();
  });
  test("asks compare by what they show", () => {
    expect(sameRequest(header(400), header(400))).toBe(true);
    expect(sameRequest(header(400), header(401))).toBe(false);
    expect(sameRequest(cover, { ...cover, caption: { text: "Entrando…" } })).toBe(false);
  });
});
