import { describe, expect, test } from "bun:test";
import { settleScript } from "../src/browser/surface";

/**
 * The settling script on a stand-in page: a DOM that only records its observer and a `fetch` the
 * test answers by hand, so what the wait waits for is the page's own request, not a timer.
 */
function page(readyState?: string) {
  let observer: (() => void) | null = null;
  const answers: (() => void)[] = [];
  const doc: { readyState?: string; querySelectorAll?: (sel: string) => unknown[] } = readyState ? { readyState } : {};
  const win: Record<PropertyKey, unknown> = {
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
    ) as Promise<boolean>;
  return {
    doc,
    run,
    domChanged: () => observer?.(),
    /** What the page's script does on a click: ask, then draw the answer. */
    click: () => {
      (win.fetch as () => Promise<void>)().then(() => observer?.());
    },
    answer: () => answers.shift()?.(),
  };
}

describe("settling after an action", () => {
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
});
