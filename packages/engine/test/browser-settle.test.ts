import { describe, expect, test } from "bun:test";
import { restScript, settleScript } from "../src/browser/surface";

/**
 * The settling script on a stand-in page: a DOM that only records its observer and a `fetch` the
 * test answers by hand, so what the wait waits for is the page's own request, not a timer.
 */
interface Doc {
  readyState?: string;
  contentType?: string;
  body?: { innerText: string };
  images?: unknown[];
  querySelectorAll?: (sel: string) => unknown[];
  addEventListener?: (name: string, cb: (e: unknown) => void) => void;
}
function page(readyState?: string) {
  let observer: (() => void) | null = null;
  const answers: (() => void)[] = [];
  const doc: Doc = readyState ? { readyState } : {};
  const win: Record<PropertyKey, unknown> = {
    innerWidth: 1280,
    innerHeight: 800,
    fetch: () =>
      new Promise<void>((resolve) => {
        answers.push(resolve);
      }),
  };
  class Observer {
    constructor(cb: () => void) {
      observer = cb;
    }
    observe() {}
  }
  const run = (js: string) =>
    new Function("window", "document", "MutationObserver", "performance", "setTimeout", `return ${js}`)(
      win,
      doc,
      Observer,
      performance,
      setTimeout,
    ) as Promise<unknown>;
  return {
    doc,
    win,
    run,
    domChanged: () => observer?.(),
    /** What the page's script does on a click: ask, then draw the answer. */
    click: () => {
      (win.fetch as () => Promise<void>)().then(() => observer?.());
    },
    answer: () => answers.shift()?.(),
  };
}

describe.concurrent("settling after an action", () => {
  test("waits for a request the click started, then for its answer to be drawn", async () => {
    const p = page();
    await p.run(settleScript(true)); // the look after opening installs the watch
    p.click();
    const t0 = performance.now();
    let done = false;
    const waited = p.run(settleScript(true, 400)).then(() => {
      done = true;
    });
    setTimeout(() => p.answer(), 700); // later than the 400 ms a click gets for its first change
    await Bun.sleep(600);
    expect(done).toBe(false);
    await waited;
    expect(performance.now() - t0).toBeGreaterThanOrEqual(700);
  });

  test("a request left open from before the action doesn't hold every step", async () => {
    const p = page();
    await p.run(settleScript(true));
    p.click(); // a long poll that never answers
    await Bun.sleep(1100);
    const t0 = performance.now();
    await p.run(settleScript(true));
    expect(performance.now() - t0).toBeLessThan(600);
  });

  test("with nothing pending, it returns once the DOM is quiet", async () => {
    const p = page();
    const t0 = performance.now();
    await p.run(settleScript(true));
    expect(performance.now() - t0).toBeLessThan(400);
  });

  test("waits while the document is still loading before resolving", async () => {
    const p = page("loading");
    let done = false;
    const waited = p.run(settleScript(true)).then(() => {
      done = true;
    });
    await Bun.sleep(100);
    expect(done).toBe(false);
    p.doc.readyState = "interactive";
    await waited;
    expect(done).toBe(true);
  });

  test("a visible skeleton holds the wait until it goes, a hidden one never does", async () => {
    const p = page();
    let shown = true;
    const bar = { getClientRects: () => (shown ? [{}] : []) };
    const asked: string[] = [];
    p.doc.querySelectorAll = (sel) => {
      asked.push(sel);
      return [bar];
    };
    let done = false;
    const t0 = performance.now();
    const waited = p.run(settleScript(true)).then(() => {
      done = true;
    });
    await Bun.sleep(300);
    expect(done).toBe(false);
    expect(asked[0]).toContain('[aria-busy="true"]');
    expect(asked[0]).toContain("skeleton");
    shown = false;
    await waited;
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  test("a skeleton that never goes away is waited on for 2 s at most", async () => {
    const p = page();
    p.doc.querySelectorAll = () => [{ getClientRects: () => [{}] }];
    const t0 = performance.now();
    await p.run(settleScript(true));
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1900);
    expect(took).toBeLessThan(2600);
  });

  test("a second wait on a page the first one gave up on returns at once", async () => {
    const p = page();
    p.doc.querySelectorAll = () => [{ getClientRects: () => [{}] }];
    await p.run(settleScript(true));
    const t0 = performance.now();
    await p.run(settleScript(false));
    expect(performance.now() - t0).toBeLessThan(100);
    // The next action's own wait starts over: its placeholder may be a real one.
    let done = false;
    const next = p.run(settleScript(true)).then(() => {
      done = true;
    });
    await Bun.sleep(300);
    expect(done).toBe(false);
    p.doc.querySelectorAll = () => [];
    await next;
  });

  test("a placeholder with its words in it, or below the fold, is no reason to wait", async () => {
    const box = (top: number, textContent = "") => ({
      textContent,
      getAttribute: () => null,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ top, bottom: top + 100, left: 0, right: 400 }),
    });
    for (const el of [box(100, "Shimmering headline"), box(5000)]) {
      const p = page();
      p.doc.querySelectorAll = (sel) => (sel.includes("skeleton") ? [el] : []);
      const t0 = performance.now();
      await p.run(settleScript(true));
      expect(performance.now() - t0).toBeLessThan(600);
    }
  });
});

const TEXT = "A page with its content on it. ".repeat(10);
/** A page already open, with its text drawn. */
function drawnPage() {
  const p = page("complete");
  p.doc.contentType = "text/html";
  p.doc.body = { innerText: TEXT };
  p.doc.images = [];
  p.doc.querySelectorAll = () => [];
  return p;
}
const took = async (wait: Promise<unknown>) => {
  const t0 = performance.now();
  const result = await wait;
  return { ms: performance.now() - t0, result };
};

describe.concurrent("settling a page just opened", () => {
  test("drawn and still, it is ready with a stream left open", async () => {
    const p = drawnPage();
    // The page's own script asks as soon as it is watched, and is never answered.
    const wait = p.run(settleScript(true));
    p.click();
    const { ms } = await took(wait);
    expect(ms).toBeGreaterThanOrEqual(280);
    expect(ms).toBeLessThan(1500);
  });

  test("drawn in bursts, the gaps between them don't end the wait", async () => {
    const p = drawnPage();
    let bursts = 0;
    const timer = setInterval(() => {
      p.domChanged();
      if (++bursts === 5) clearInterval(timer);
    }, 90);
    await p.run(settleScript(true));
    expect(bursts).toBe(5);
  });

  test("blank, it is waited on until something shows, for 2 s at most", async () => {
    const p = drawnPage();
    p.doc.body = { innerText: "" };
    setTimeout(() => {
      p.doc.body = { innerText: TEXT };
      p.domChanged();
    }, 700);
    const shown = await took(p.run(settleScript(true)));
    expect(shown.ms).toBeGreaterThanOrEqual(700);
    expect(shown.ms).toBeLessThan(1600);

    const never = drawnPage();
    never.doc.body = { innerText: "" };
    const blank = await took(never.run(settleScript(true)));
    expect(blank.ms).toBeGreaterThanOrEqual(1900);
    expect(blank.ms).toBeLessThan(2600);
  });

  test("a sign-in form of few words is not a blank page", async () => {
    const p = drawnPage();
    p.doc.body = { innerText: "Email" };
    const field = {
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ top: 100, bottom: 130, left: 0, right: 300 }),
    };
    p.doc.querySelectorAll = (sel) => (sel.startsWith("input") ? [field] : []);
    expect((await took(p.run(settleScript(true)))).ms).toBeLessThan(800);
  });
});

describe.concurrent("a pause the agent asked for", () => {
  test("is over once the page has nothing left to show, and says after how long", async () => {
    const p = drawnPage();
    const { ms, result } = await took(p.run(restScript(2000)));
    expect(ms).toBeGreaterThanOrEqual(480);
    expect(ms).toBeLessThan(1200);
    expect(result).toBeNumber();
  });

  test("never lasts longer than asked, on a page that never rests", async () => {
    const p = drawnPage();
    const timer = setInterval(() => p.domChanged(), 60);
    const { ms, result } = await took(p.run(restScript(900)));
    clearInterval(timer);
    expect(ms).toBeGreaterThanOrEqual(890);
    expect(ms).toBeLessThan(1400);
    expect(result).toBeNull();
  });

  test("waits for a request on its way, and for its answer to be drawn", async () => {
    const p = drawnPage();
    await p.run(settleScript(true));
    p.click();
    setTimeout(() => p.answer(), 900);
    const { ms } = await took(p.run(restScript(3000)));
    expect(ms).toBeGreaterThanOrEqual(1400);
    expect(ms).toBeLessThan(2600);
  });

  test("waits for a spinner, a picture and a frame in view", async () => {
    const inView = { top: 10, bottom: 60, left: 10, right: 60 };
    const at = (extra: object = {}) => ({
      textContent: "",
      getAttribute: () => null,
      getClientRects: () => [{}],
      getBoundingClientRect: () => inView,
      ...extra,
    });
    const picture = drawnPage();
    picture.doc.images = [at({ complete: false })];
    expect((await took(picture.run(restScript(900)))).result).toBeNull();

    const spinner = drawnPage();
    spinner.doc.querySelectorAll = (sel) => (sel.includes("spinner") ? [at({ textContent: "Loading…" })] : []);
    expect((await took(spinner.run(restScript(900)))).result).toBeNull();

    // A payment form's frame, put on the page after it loaded: over once it says it loaded too.
    const framed = drawnPage();
    let loaded: (e: unknown) => void = () => undefined;
    framed.doc.addEventListener = (_name, cb) => {
      loaded = cb;
    };
    await framed.run(settleScript(true));
    const frame = at({ tagName: "IFRAME" });
    framed.doc.querySelectorAll = (sel) => (sel === "iframe" ? [frame] : []);
    setTimeout(() => loaded({ target: frame }), 700);
    const { ms, result } = await took(framed.run(restScript(3000)));
    expect(ms).toBeGreaterThanOrEqual(1180);
    expect(result).toBeNumber();
  });

  test("asked again on a page that hasn't changed, it is kept whole; once it changed, it may end early again", async () => {
    const p = drawnPage();
    expect((await took(p.run(restScript(1000)))).result).toBeNumber();
    const again = await took(p.run(restScript(1000)));
    expect(again.result).toBeNull();
    expect(again.ms).toBeGreaterThanOrEqual(990);
    p.domChanged();
    expect((await took(p.run(restScript(1000)))).result).toBeNumber();
  });

  test("works on a page a server before this one was watching", async () => {
    const p = drawnPage();
    const key = Symbol.for("agentes.settle");
    (p.win as Record<PropertyKey, unknown>)[key] = { last: performance.now(), reqs: new Set() };
    expect((await took(p.run(restScript(1000)))).result).toBeNumber();
  });
});
