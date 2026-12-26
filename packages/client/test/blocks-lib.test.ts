import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Poll } from "../src/api/types";
import { BLOCK_KIT_CSS, BLOCK_KIT_JS } from "../src/lib/block-kit";
import {
  BLOCK_VIEWPORT,
  blockEvent,
  blockPage,
  newerBlockState,
  pollAnswered,
  pollIsOpen,
  pollTally,
  pollToggle,
  stateChanges,
  stateForPage,
} from "../src/lib/blocks";

const HOST = {
  theme: "dark" as const,
  ramp: ["#111"],
  locale: "pt-BR",
  labels: { send: "Mandar", more: "Mais", thousand: "mil" },
};

describe("a block's page", () => {
  test("the policy comes before the kit, and the kit before what the agent wrote", () => {
    const page = blockPage('<ac-stat label="x"></ac-stat>', HOST);
    const policy = page.indexOf("Content-Security-Policy");
    expect(policy).toBeGreaterThan(0);
    expect(page.indexOf('content="off"')).toBeGreaterThan(0);
    expect(page.indexOf('content="off"')).toBeLessThan(policy);
    expect(policy).toBeLessThan(page.indexOf("window.__block"));
    expect(page.indexOf("window.__block")).toBeLessThan(page.indexOf("customElements.define"));
    expect(page.indexOf("customElements.define")).toBeLessThan(page.indexOf('<ac-stat label="x">'));
  });

  test("the page is as wide as the phone's web view shows it, and what it holds stays inside that width", () => {
    const page = blockPage("<p>a</p>", HOST);
    expect(BLOCK_VIEWPORT).toContain('name="viewport"');
    expect(BLOCK_VIEWPORT).toContain("width=device-width");
    // After the policy (nothing comes before it), before what the agent wrote.
    expect(page.indexOf(BLOCK_VIEWPORT)).toBeGreaterThan(page.indexOf("Content-Security-Policy"));
    expect(page.indexOf(BLOCK_VIEWPORT)).toBeLessThan(page.indexOf("<p>a</p>"));
    expect(BLOCK_KIT_CSS).toContain("overflow-wrap:break-word");
    expect(BLOCK_KIT_CSS).toContain(":where(body>*){min-width:0;max-width:100%}");
    // A table wider than the block scrolls inside it instead of being cut at the edge.
    expect(BLOCK_KIT_CSS).toContain("ac-table{overflow-x:auto");
  });

  test("what the person set can't close the script it travels in", () => {
    const page = blockPage("<p>a</p>", { ...HOST, state: { name: "</script><script>x()</script>" } });
    expect(page).not.toContain("</script><script>x()");
  });

  test("the kit can sit in a page's script and speaks to both hosts", () => {
    expect(BLOCK_KIT_JS).not.toContain("</script");
    expect(BLOCK_KIT_JS).toContain("window.ReactNativeWebView");
    expect(BLOCK_KIT_JS).toContain("parent.postMessage");
  });

  test("nothing in the kit outweighs a plain button's look", () => {
    // That look sits in `:where`, which weighs nothing: a bare `button{...}` reset would take its padding and weight.
    expect(BLOCK_KIT_CSS).toContain(":where(button){");
    expect(BLOCK_KIT_CSS).not.toMatch(/(^|[\n}])button\{/);
  });

  test("a theme change from the app reaches every part of a block in one frame, as in the app", () => {
    expect(BLOCK_KIT_CSS).toContain(
      "html[data-theme-switching] *,html[data-theme-switching] *::before,html[data-theme-switching] *::after{transition:none!important}",
    );
    const theme = BLOCK_KIT_JS.slice(BLOCK_KIT_JS.indexOf("function theme(t,live)"));
    const on = theme.indexOf('d.setAttribute("data-theme-switching","")');
    expect(on).toBeGreaterThan(0);
    expect(on).toBeLessThan(theme.indexOf("d.dataset.theme=t"));
    expect(theme).toContain('removeAttribute("data-theme-switching")');
    expect(BLOCK_KIT_JS).toContain("if(m.theme){theme(m.theme,1);");
  });

  test("what the kit shares with the app has the app's values, in both themes", () => {
    const tokens = readFileSync(join(import.meta.dir, "../../ui/src/styles/tokens.css"), "utf8");
    const brief = (v: string | undefined) =>
      v
        ?.toLowerCase()
        .replace(/\s+/g, "")
        .replace(/\b0\./g, ".")
        .replace(/#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3\b/, "#$1$2$3");
    const value = (sheet: string, name: string) => new RegExp(`--${name}:\\s*([^;}]+)`).exec(sheet)?.[1];
    const app = tokens.split('[data-theme="dark"]');
    const kit = BLOCK_KIT_CSS.split("html[data-theme=dark]");
    for (const name of "ink ink2 muted faint line line2 raised sunken ok warn danger plate".split(" "))
      for (const [ours = "", theirs = ""] of [
        [kit[0], app[0]],
        [kit[1], app[1]],
      ]) {
        expect(value(ours, name)).toBeDefined();
        expect(brief(value(ours, name))).toBe(brief(value(theirs, name)));
      }
  });

  test("plain HTML wears the app's look at no weight, so an agent's CSS always wins", () => {
    for (const rule of ["h1,h2,h3", "ul,ol", "table:not([class])", "progress,meter", "code,kbd", "label"])
      expect(BLOCK_KIT_CSS).toContain(`:where(${rule})`);
    expect(BLOCK_KIT_CSS).toContain("select:not([class])");
  });

  test("the parts an agent builds from are there, and its tones follow the theme", () => {
    for (const part of ["ac-card", "ac-result"]) expect(BLOCK_KIT_JS).toContain(`E("${part}"`);
    expect(BLOCK_KIT_CSS).toContain("ac-actions{display:flex");
    // The answer keeps the block's width in a centered layout, and its actions follow it.
    expect(BLOCK_KIT_CSS).toContain("ac-result{width:100%}");
    expect(BLOCK_KIT_CSS).toContain("ac-result + ac-actions,ac-actions[align=center]{justify-content:center}");
    expect(BLOCK_KIT_JS).toContain('d.style.setProperty("--s"+(i+1),c)');
  });

  test("a plain button stacked tight under something gets room, measured from the page", () => {
    expect(BLOCK_KIT_CSS).toContain(":where(button[data-air]:not([class])){margin-top:12px}");
    expect(BLOCK_KIT_JS).toContain('b.setAttribute("data-air","")');
  });

  test("the only plain button showing is the block's main action", () => {
    expect(BLOCK_KIT_CSS).toContain(":where(button[data-lead]:not([class])){");
    expect(BLOCK_KIT_JS).toContain('b.toggleAttribute("data-lead",live.length===1&&live[0]===b)');
  });
});

describe("what a frame may say", () => {
  test("only what is ours, in bounds", () => {
    expect(blockEvent({ type: "height", height: 10 })).toBeNull();
    expect(blockEvent("not json")).toBeNull();
    expect(blockEvent({ dougbot: 1, type: "navigate", to: "x" })).toBeNull();
    expect(blockEvent({ dougbot: 1, type: "height", height: -1 })).toBeNull();
    expect(blockEvent({ dougbot: 1, type: "height", height: 1e9 })).toEqual({ type: "height", height: 20_000 });
    expect(blockEvent('{"dougbot":1,"type":"ready"}')).toEqual({ type: "ready" });
  });

  test("a draft is plain text, cut to size, and empty can't be sent", () => {
    const e = blockEvent({
      dougbot: 1,
      type: "draft",
      label: "L".repeat(99),
      text: `a\n\n${"b".repeat(3000)}`,
      ready: true,
    });
    expect(e).toMatchObject({ type: "draft", ready: true });
    if (e?.type !== "draft") throw new Error("no draft");
    expect(e.label).toHaveLength(40);
    expect(e.text).toHaveLength(2000);
    expect(e.text.startsWith("a b")).toBe(true);
    expect(blockEvent({ dougbot: 1, type: "draft", label: "Go", text: "  ", ready: true })).toMatchObject({
      ready: false,
    });
    expect(blockEvent({ dougbot: 1, type: "draft", text: "x", ready: true })).toBeNull();
  });
});

describe("one state for everyone (ADR 0113)", () => {
  test("a state says whether the person touched the page; a draw counts only then", () => {
    expect(blockEvent({ dougbot: 1, type: "state", state: { a: 1 } })).toEqual({
      type: "state",
      state: { a: 1 },
      used: false,
    });
    expect(blockEvent({ dougbot: 1, type: "state", state: [1] })).toBeNull();
    const draw = { dougbot: 1, type: "draw", name: "nome", options: ["Bento", 2] };
    expect(blockEvent({ ...draw, used: true })).toEqual({ type: "draw", name: "nome", options: ["Bento", "2"] });
    // A page drawing as it opens would draw again for everyone who opens it.
    expect(blockEvent(draw)).toBeNull();
    expect(blockEvent({ ...draw, used: true, options: ["só"] })).toBeNull();
    expect(blockEvent({ ...draw, used: true, name: "no spaces" })).toBeNull();
  });

  test("only what the page changed goes out", () => {
    expect(stateChanges({ a: 1, b: [1, 2], c: "x" }, { a: 1, b: [1, 2] })).toEqual({ c: "x" });
    expect(stateChanges({ a: 1 }, { a: 1 })).toBeNull();
    expect(stateChanges({ "bad name": 1, u: undefined }, {})).toBeNull();
  });

  test("a page isn't told back what the person is still changing; the newest rev wins", () => {
    const block = { id: "b", version: 1, state: { x: 5, y: 2 }, changes: {}, rev: 4 };
    expect(stateForPage(block, new Set(["x"]))).toEqual({ state: { y: 2 }, who: {} });
    expect(newerBlockState({ ...block, rev: 5 }, block).rev).toBe(5);
    expect(newerBlockState(undefined, block)).toBe(block);
  });

  test("the kit shares a value only after the person touched the page, and takes everyone's from the app", () => {
    expect(BLOCK_KIT_JS).toContain('post({type:"state",state:state,used:used})');
    expect(BLOCK_KIT_JS).toContain("draw:function(name,options)");
    expect(BLOCK_KIT_JS).toContain('if(m.state&&typeof m.state==="object"){Object.assign(state,m.state)');
  });
});

/**
 * The kit run with just enough of a page to start: what it posts is what the app would hear. No parts on it, so no
 * DOM is needed.
 */
function startKit() {
  const posts: { type: string; message?: string }[] = [];
  const window: Record<string, unknown> = {
    __block: { state: {} },
    ReactNativeWebView: { postMessage: (data: string) => posts.push(JSON.parse(data)) },
    localStorage: { length: 0 },
    sessionStorage: { length: 0 },
  };
  const node = () => ({ dataset: {}, style: { setProperty() {} } });
  const document = {
    cookie: "",
    documentElement: node(),
    body: { getBoundingClientRect: () => ({ height: 10 }) },
    querySelectorAll: () => [],
  };
  const run = new Function("window", "document", "customElements", "HTMLElement", "addEventListener", BLOCK_KIT_JS);
  run(window, document, { define() {} }, class {}, () => {});
  const agentes = window.agentes as {
    set: (name: string, value: unknown) => void;
    on: (f: (s: Record<string, number | undefined>) => void) => void;
  };
  const settled = () => new Promise((done) => setTimeout(done, 20));
  return { agentes, settled, of: (type: string) => posts.filter((p) => p.type === type) };
}

describe("a page can't hang on its own redraws", () => {
  test("setting what is already there changes nothing, so a handler that sets settles", async () => {
    const kit = startKit();
    kit.agentes.on(() => kit.agentes.set("top", 3));
    await kit.settled();
    expect(kit.of("state").length).toBeLessThanOrEqual(2);
    expect(kit.of("error")).toEqual([]);
  });

  test("a handler that keeps changing the state stops after a bounded chain and says why", async () => {
    const kit = startKit();
    kit.agentes.on((s) => kit.agentes.set("n", (s.n ?? 0) + 1));
    await kit.settled();
    expect(kit.of("error")).toHaveLength(1);
    expect(kit.of("error")[0]?.message).toContain("agentes.on");
    expect(kit.of("state").length).toBeLessThanOrEqual(52);
  });

  test("the app hears the state only when it changed", async () => {
    const kit = startKit();
    kit.agentes.set("a", [1, 2]);
    await kit.settled();
    kit.agentes.set("a", [1, 2]);
    await kit.settled();
    expect(kit.of("state")).toHaveLength(1);
  });
});

describe("polls", () => {
  const poll: Poll = {
    id: "p",
    closesAt: "2030-01-01T00:00:00.000Z",
    closedAt: null,
    people: 4,
    votes: [
      { userId: "a", option: 0 },
      { userId: "b", option: 0 },
      { userId: "b", option: 1 },
    ],
  };

  test("who marked what, and how many answered", () => {
    expect(pollTally(["X", "Y"], poll)).toEqual([
      { option: 0, label: "X", voters: ["a", "b"], share: 0.5 },
      { option: 1, label: "Y", voters: ["b"], share: 0.25 },
    ]);
    expect(pollAnswered(poll)).toBe(2);
  });

  test("a tap marks, moves or clears", () => {
    expect(pollToggle(poll, "a", 1, false)).toEqual([1]);
    expect(pollToggle(poll, "a", 1, true)).toEqual([0, 1]);
    expect(pollToggle(poll, "b", 0, true)).toEqual([1]);
    expect(pollToggle(poll, "a", 0, false)).toEqual([]);
  });

  test("open until its time or its close", () => {
    expect(pollIsOpen(poll, Date.parse("2029-12-31T00:00:00.000Z"))).toBe(true);
    expect(pollIsOpen(poll, Date.parse("2030-01-02T00:00:00.000Z"))).toBe(false);
    expect(pollIsOpen({ ...poll, closedAt: "2029-01-01T00:00:00.000Z" }, 0)).toBe(false);
  });
});

describe("block-kit optimizations parity (fmt cache, ImageData canvas, read-then-write lead)", () => {
  test("cached Intl.NumberFormat in agentes.fmt matches toLocaleString across all formats", () => {
    const kit = startKit();
    const fmt = (kit.agentes as unknown as { fmt: (v: unknown, f?: string, u?: string) => string }).fmt;
    expect(fmt(1200, "brl")).toBe(`R$ ${(1200).toLocaleString("en", { maximumFractionDigits: 0 })}`);
    expect(fmt(12.34, "mil")).toBe(`R$ ${(12.34).toLocaleString("en", { maximumFractionDigits: 1 })}k`);
    expect(fmt(42.56, "pct")).toBe(`${(42.56).toLocaleString("en", { maximumFractionDigits: 1 })}%`);
    expect(fmt(99.9, "int")).toBe((99.9).toLocaleString("en", { maximumFractionDigits: 0 }));
    expect(fmt(3.25, undefined, "h")).toBe(`${(3.25).toLocaleString("en", { maximumFractionDigits: 1 })} h`);
    expect(fmt(null)).toBe("–");
    expect(fmt(Number.NaN, "brl")).toBe("–");
    expect(fmt("texto")).toBe("texto");
  });

  test("bars() and line() ImageData rendering produces pixel-identical RGBA output to fillRect in 1 draw call per canvas", () => {
    const hexToRgba = (hex: string): [number, number, number, number] => [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
      255,
    ];
    const ramp = ["#cfe2ff", "#9ec5ff", "#5aa8ff", "#3d8bff", "#0063d1", "#00408a"];
    const B = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
    const bay = (x: number, y: number) => B[((y & 3) << 2) | (x & 3)] ?? 0;

    const elements: Record<string, new () => Record<string, unknown>> = {};
    const doc = {
      cookie: "",
      documentElement: {
        dataset: { theme: "light" },
        style: { setProperty() {} },
        setAttribute() {},
        removeAttribute() {},
      },
      body: { getBoundingClientRect: () => ({ height: 100 }) },
      querySelectorAll: () => [],
    };
    const win: Record<string, unknown> = {
      __block: { theme: "light", ramp, locale: "en", state: {} },
      ReactNativeWebView: { postMessage() {} },
      localStorage: { length: 0 },
      sessionStorage: { length: 0 },
    };
    const run = new Function("window", "document", "customElements", "HTMLElement", "addEventListener", BLOCK_KIT_JS);
    run(
      win,
      doc,
      { define: (n: string, cls: new () => Record<string, unknown>) => (elements[n] = cls) },
      class {
        attrs: Record<string, string> = {};
        getAttribute(k: string) {
          return k in this.attrs ? (this.attrs[k] ?? null) : null;
        }
      },
      () => {},
    );

    const ChartCls = elements["ac-chart"];
    if (!ChartCls) throw new Error("missing ac-chart");
    const W = 120;
    const cols = Math.ceil(W / 2);

    // 1. Bars pixel-by-pixel parity (bar 0 uses .8, bar 1 & 2 share .55)
    const barImages: Uint8ClampedArray[] = [];
    let barFillRects = 0;
    let barPuts = 0;
    const barCanvases = [0, 1, 2].map(() => ({
      width: 0,
      height: 0,
      style: {},
      getContext: () => ({
        fillStyle: "",
        fillRect: () => barFillRects++,
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (img: { data: Uint8ClampedArray }) => {
          barPuts++;
          barImages.push(new Uint8ClampedArray(img.data));
        },
      }),
    }));
    const barRows = [0, 1, 2].map(() => ({
      dataset: {},
      querySelector: (s: string) => (s === ".ac-bar__f" ? { style: {} } : { textContent: "" }),
    }));
    const barInst = new ChartCls() as Record<string, unknown> & {
      attrs: Record<string, string>;
      bars: (d: Array<{ label: string; value: number }>, v: Record<string, unknown>) => void;
    };
    barInst.attrs = { bind: "d" };
    barInst.body = {
      innerHTML: "",
      querySelector: (s: string) => (s === ".ac-bar__r" ? { clientWidth: W } : { dataset: {} }),
      querySelectorAll: (s: string) => (s === "canvas" ? barCanvases : barRows),
    };
    barInst.bars(
      [
        { label: "A", value: 10 },
        { label: "B", value: 5 },
        { label: "C", value: 2 },
      ],
      {},
    );
    expect(barFillRects).toBe(0);
    expect(barPuts).toBe(3);
    for (let i = 0; i < 3; i++) {
      const ref = new Uint8ClampedArray(cols * 7 * 4);
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < cols; x++) {
          const q = (0.12 + (x / (cols - 1)) * (i === 0 ? 0.8 : 0.55)) * 5;
          const lo = Math.floor(q);
          const t = Math.min(5, lo + (q - lo > bay(x, y) ? 1 : 0));
          const [r, g, b, a] = hexToRgba(ramp[t] ?? "#000000");
          const off = (y * cols + x) * 4;
          ref[off] = r;
          ref[off + 1] = g;
          ref[off + 2] = b;
          ref[off + 3] = a;
        }
      }
      expect(barImages[i]).toEqual(ref);
    }

    // 2. Line chart pixel-by-pixel parity + monotonic pi cursor
    const lineImgs: Uint8ClampedArray[] = [];
    let lineFillRects = 0;
    let linePuts = 0;
    const lineCanvas = {
      width: 0,
      height: 0,
      style: {},
      getContext: () => ({
        fillStyle: "",
        fillRect: () => lineFillRects++,
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: (img: { data: Uint8ClampedArray }) => {
          linePuts++;
          lineImgs.push(new Uint8ClampedArray(img.data));
        },
      }),
    };
    const lineBox = {
      clientWidth: W,
      style: { setProperty() {} },
      addEventListener() {},
      querySelector: (s: string) =>
        s === "svg" ? { setAttribute() {} } : s === "path" ? { setAttribute() {}, style: {} } : lineCanvas,
    };
    const lineInst = new ChartCls() as Record<string, unknown> & {
      attrs: Record<string, string>;
      line: (d: Array<{ label: string; value: number }>) => void;
    };
    lineInst.attrs = { bind: "d", type: "line" };
    let htmlSet = false;
    lineInst.body = {
      set innerHTML(_v: string) {
        htmlSet = true;
      },
      get firstChild() {
        return lineBox;
      },
      querySelector: (s: string) => (s === ".ac-line" ? (htmlSet ? lineBox : null) : { innerHTML: "" }),
    };
    const pts = [
      { label: "Jan", value: 10 },
      { label: "Feb", value: 40 },
      { label: "Mar", value: 25 },
      { label: "Apr", value: 60 },
    ];
    lineInst.line(pts);
    expect(lineFillRects).toBe(0);
    expect(linePuts).toBe(1);
    const H = 130;
    const rows = H / 2;
    const vals = pts.map((p) => p.value);
    const mx = Math.max(...vals);
    const lo = Math.min(...vals);
    const pad = (mx - lo) * 0.35 || mx * 0.1 || 1;
    const mn = lo < 0 ? lo - pad : Math.max(0, lo - pad);
    const sp = mx - mn || 1;
    const P = pts.map(
      (x, i) => [(i / (pts.length - 1)) * W, H - 6 - ((x.value - mn) / sp) * (H - 6 - 8)] as [number, number],
    );
    const refLine = new Uint8ClampedArray(cols * rows * 4);
    for (let x = 0; x < cols; x++) {
      const px = x * 2;
      let i = 0;
      while (i < P.length - 2 && (P[i + 1]?.[0] ?? 0) < px) i++;
      const a = P[i] ?? [0, 0];
      const b = P[i + 1] ?? a;
      let k = b[0] === a[0] ? 0 : (px - a[0]) / (b[0] - a[0]);
      k = k * k * (3 - 2 * k);
      const y0 = Math.round((a[1] + (b[1] - a[1]) * k) / 2) + 2;
      for (let y = y0; y < rows; y++) {
        const q = 1 - (y - y0) / (rows - y0 + 1);
        if (q * 0.85 > bay(x, y) + 0.1) {
          const [r, g, bl, al] = hexToRgba(q > 0.6 ? (ramp[1] ?? "#000000") : (ramp[0] ?? "#000000"));
          const off = (y * cols + x) * 4;
          refLine[off] = r;
          refLine[off + 1] = g;
          refLine[off + 2] = bl;
          refLine[off + 3] = al;
        }
      }
    }
    expect(lineImgs[0]).toEqual(refLine);
  });

  test("lead() performs all layout reads before any DOM attribute writes", async () => {
    const ops: string[] = [];
    const mkBtn = (top: number, prevBottom: number) => ({
      offsetParent: {},
      previousElementSibling: {
        getBoundingClientRect: () => {
          ops.push("read");
          return { bottom: prevBottom };
        },
      },
      closest: () => null,
      hasAttribute: () => false,
      getBoundingClientRect: () => {
        ops.push("read");
        return { top };
      },
      toggleAttribute: () => ops.push("write"),
      setAttribute: () => ops.push("write"),
    });
    const btns = [mkBtn(102, 100), mkBtn(202, 200), mkBtn(350, 300)];
    const doc = {
      cookie: "",
      documentElement: { dataset: {}, style: { setProperty() {} } },
      body: { getBoundingClientRect: () => ({ height: 10 }) },
      querySelectorAll: (sel: string) => (sel.includes("button") ? btns : []),
    };
    const win: Record<string, unknown> = {
      __block: { state: {} },
      ReactNativeWebView: { postMessage() {} },
      localStorage: { length: 0 },
      sessionStorage: { length: 0 },
    };
    const run = new Function("window", "document", "customElements", "HTMLElement", "addEventListener", BLOCK_KIT_JS);
    run(win, doc, { define() {} }, class {}, () => {});
    (win.agentes as { set: (k: string, v: number) => void }).set("x", 1);
    await new Promise((r) => setTimeout(r, 15));
    const firstWrite = ops.indexOf("write");
    const lastRead = ops.lastIndexOf("read");
    expect(firstWrite).toBeGreaterThan(0);
    expect(lastRead).toBeLessThan(firstWrite);
  });
});
