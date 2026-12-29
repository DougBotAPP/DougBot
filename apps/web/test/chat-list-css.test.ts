import { expect, test } from "bun:test";
import { exhaust } from "@dougbot/ui/testing/property";
import { builtCss, declarations, rules } from "./built-css";

test("03d0d7d8e4: what ships never lets the chat list shrink what it holds", async () => {
  const css = await builtCss("src/styles.css", "src/components/threads/threads.css");
  // The list is a column flexbox taller than its box. A row the browser skips has no content to stop it shrinking, nor
  // has a box that clips its overflow (a range thread's context): either would be laid out at its padding, and a row
  // that hover or focus just left would move the rows under a tap until the next frame.
  expect(declarations(css, ".channel__messages > *")).toContainEqual(["flex-shrink", "0"]);
  const row = declarations(css, ".channel__messages .ac-msg");
  expect(row).toContainEqual(["content-visibility", "auto"]);
  expect(row.findLast(([p]) => p === "contain-intrinsic-size")?.[1]).toStartWith("auto ");
  // No rule gives a row or the context block a flex of its own (`flex` sets flex-shrink too).
  const all = rules(css);
  exhaust(
    all.filter((r) => r.declarations.some(([p]) => p === "flex" || p === "flex-shrink")),
    (rule) => {
      for (const selector of rule.selectors)
        expect(selector).not.toMatch(/\.(ac-msg(--[\w-]+)?|thread-context)(?![\w-])[^ >+~]*$/);
    },
  );
});

test("a7c1ded22c: every thread line can shorten count and time while faces, state and stub icon keep their boxes", async () => {
  const css = await builtCss("src/components/threads/threads.css");
  const style = (selector: string) => Object.fromEntries(declarations(css, selector));
  exhaust(
    [".thread-line > b", ".thread-line__when", ".thread-line__when > time", ".thread-line__when > .thread-line__held"],
    (selector) => {
      expect(style(selector)).toMatchObject({ "min-width": "0", overflow: "hidden", "text-overflow": "ellipsis" });
    },
  );
  expect(Number(style(".thread-line__when")["flex-shrink"])).toBeGreaterThan(1);
  exhaust([".thread-line__state", ".thread-line__who", ".thread-head__who", ".thread-stub__icon"], (selector) => {
    expect(style(selector).flex).toBe("none");
  });
  expect(style(".thread-head__who")).toMatchObject({ "align-self": "flex-start", height: "24px" });
  const icon = style(".thread-stub__icon");
  expect(icon.width).toBe(icon.height);
  expect(Object.keys(icon).filter((p) => p.startsWith("background") || p === "border-radius")).toEqual([]);
});
