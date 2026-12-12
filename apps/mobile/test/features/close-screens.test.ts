import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  afterScreensClose,
  CLOSE_MAX_MS,
  CLOSE_SETTLE_MS,
  type Closer,
  closeScreens,
} from "../../src/features/server/close-screens";

const source = (file: string) => readFileSync(path.join(import.meta.dir, "../../src", file), "utf8");

/** A navigation whose screens drop `dropAfter` polls after `dismissTo`, and a clock that only the waits move. */
function fake(open: boolean, dropAfter = 0) {
  const log: string[] = [];
  let polls = -1;
  let clock = 0;
  const nav: Closer = {
    canDismiss() {
      if (polls < 0) return open;
      polls += 1;
      return polls <= dropAfter;
    },
    dismissTo(href) {
      log.push(`dismissTo ${href}`);
      polls = 0;
    },
  };
  const wait = async (ms: number) => {
    clock += ms;
    log.push(`wait ${ms}`);
  };
  return { nav, log, wait, now: () => clock };
}

describe("switching workspaces closes the screens first (Android closed the app)", () => {
  test("the change waits for the sheet to close and for its native close to end", async () => {
    const f = fake(true, 2);
    await afterScreensClose(f.nav, () => void f.log.push("change"), f.wait);
    expect(f.log[0]).toBe("dismissTo /");
    expect(f.log.at(-1)).toBe("change");
    expect(f.log.at(-2)).toBe(`wait ${CLOSE_SETTLE_MS}`);
  });

  test("nothing open: the change goes at once, nothing dismissed", async () => {
    const f = fake(false);
    await afterScreensClose(f.nav, () => void f.log.push("change"), f.wait);
    expect(f.log).toEqual(["change"]);
  });

  test("a navigation that never drops the screens still lets the change through", async () => {
    const f = fake(true, Number.POSITIVE_INFINITY);
    expect(await closeScreens(f.nav, f.wait, f.now)).toBe(true);
    expect(f.now()).toBeLessThanOrEqual(CLOSE_MAX_MS + CLOSE_SETTLE_MS + 50);
  });

  test("a navigation that throws doesn't stop the switch", async () => {
    const log: string[] = [];
    const nav: Closer = {
      canDismiss: () => true,
      dismissTo: () => {
        throw new Error("not ready");
      },
    };
    await afterScreensClose(
      nav,
      () => void log.push("change"),
      async () => {},
    );
    expect(log).toEqual(["change"]);
  });

  test("a second tap while the sheet is closing starts no second switch", async () => {
    const f = fake(true, 1);
    let release: () => void = () => {};
    const slow = (ms: number) => (ms === CLOSE_SETTLE_MS ? new Promise<void>((done) => (release = done)) : f.wait(ms));
    const first = afterScreensClose(f.nav, () => void f.log.push("first"), slow);
    await afterScreensClose(f.nav, () => void f.log.push("second"), f.wait);
    release();
    await first;
    expect(f.log.filter((l) => l === "first" || l === "second")).toEqual(["first"]);
  });

  test("both switches go through it: the same server's and another server's", () => {
    const rows = source("features/me/WorkspacesPages.tsx");
    expect(rows).toContain("afterScreensClose(router, () => org.setOrgId(o.id))");
    expect(rows).not.toContain("org.setOrgId(o.id);\n      router.dismissTo");
    expect(source("features/server/index.ts")).toContain("await afterScreensClose(router, () => setServer(server))");
  });
});
