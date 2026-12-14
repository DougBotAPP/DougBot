import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, render, within } from "@testing-library/react";
import {
  BrowserMark,
  BrowserStrip,
  CriteriaPixels,
  MonthRuns,
  PageSilhouette,
  PlanStrip,
  RunKey,
  RunLane,
  RunMark,
  RunStrip,
  SuggestSpark,
  ToolLevelBar,
  ToolLevelStrip,
} from "../src";

afterEach(() => cleanup());

// No pixels in the identity (the owner, 27 November 2026): the marks are plain elements, never a canvas.
describe("an agent's work at a glance, without pixels", () => {
  test("RunStrip: a bar per run, oldest left, dots for empty slots and a lime bar at work, as wide as before", () => {
    const { container } = render(
      <RunStrip slots={6} running runs={[{ status: "failed" }, { status: "ok", weight: 0.5 }, { status: "silent" }]} />,
    );
    const strip = container.querySelector(".ac-run-strip") as HTMLElement;
    expect(container.querySelector("canvas")).toBeNull();
    expect(strip.getAttribute("aria-hidden")).toBe("true");
    expect(strip.style.width).toBe(`${(6 * 4 - 1) * 2}px`);
    const kinds = [...strip.children].map((c) => c.getAttribute("data-status"));
    expect(kinds).toEqual(["empty", "empty", "silent", "ok", "failed", "running"]);
    const ok = strip.children[3] as HTMLElement;
    expect(Number(ok.style.getPropertyValue("--h"))).toBeCloseTo(0.7, 3);
  });

  test("RunLane: past runs at their time, dots for the runs to come, the bot on the next one", () => {
    const from = new Date("2026-11-27T00:00:00Z");
    const to = new Date("2026-11-28T00:00:00Z");
    const { container } = render(
      <RunLane
        from={from}
        to={to}
        now={new Date("2026-11-27T12:00:00Z")}
        past={[{ status: "ok", at: "2026-11-27T06:00:00Z" }]}
        future={["2026-11-27T18:00:00Z", "2026-11-27T21:00:00Z"]}
        who={{ name: "Theo" }}
      />,
    );
    expect(container.querySelector("canvas")).toBeNull();
    expect((container.querySelector(".ac-run-lane__line > .ac-run-bar") as HTMLElement).style.left).toBe("25%");
    const dots = container.querySelectorAll(".ac-run-lane__dot");
    expect(dots).toHaveLength(1);
    expect((dots[0] as HTMLElement).style.left).toBe("87.5%");
    // Its place is a CSS max() the test DOM doesn't keep: it is there, the next run's dot left out.
    expect(container.querySelector(".ac-run-lane__bot .ac-bot, .ac-run-lane__bot svg")).toBeTruthy();
  });

  test("a dense lane keeps every future timestamp in a single scalable track, except the bot's own slot", () => {
    const from = new Date("2026-11-27T00:00:00Z");
    const to = new Date(from.getTime() + 100 * 60_000);
    const future = Array.from({ length: 100 }, (_, index) => new Date(from.getTime() + (index + 1) * 60_000));
    const lane = <RunLane from={from} to={to} now={from} past={[]} future={future} />;
    const { container, rerender } = render(lane);
    const path = () => container.querySelector(".ac-run-lane__dots path")?.getAttribute("d");
    expect(container.querySelectorAll(".ac-run-lane__line > *")).toHaveLength(1);
    expect(path()?.match(/M/g)).toHaveLength(99);
    expect(path()?.startsWith("M2 1.5h0")).toBe(true);
    expect(path()?.endsWith("M100 1.5h0")).toBe(true);
    rerender(<RunLane from={from} to={to} now={from} past={[]} future={future} running />);
    expect(path()?.match(/M/g)).toHaveLength(100);
  });

  test("RunMark, RunKey, MonthRuns, browser marks, and the page: elements with their state", () => {
    const { container } = render(
      <div>
        <RunMark status="failed" />
        <RunKey status="next" />
        <MonthRuns
          days={5}
          today={3}
          perDay={[
            { day: 1, runs: 2, failed: 1 },
            { day: 3, runs: 4, failed: 0 },
          ]}
        />
        <BrowserStrip kinds={["open", "act", "failed"]} rows={7} />
        <BrowserMark kind="shot" />
        <PageSilhouette />
      </div>,
    );
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.querySelector(".ac-run-mark")?.getAttribute("data-status")).toBe("failed");
    expect(container.querySelector(".ac-run-key .ac-run-lane__dot")).toBeTruthy();
    const days = [...container.querySelectorAll(".ac-month-runs__day")];
    expect(days).toHaveLength(5);
    expect(days[0]?.hasAttribute("data-failed")).toBe(true);
    expect((days[0] as HTMLElement).style.getPropertyValue("--h")).toBe("0.500");
    expect(days[1]?.hasAttribute("data-empty")).toBe(true);
    expect(days[2]?.hasAttribute("data-today")).toBe(true);
    expect(days[4]?.hasAttribute("data-empty")).toBe(true);
    const browser = container.querySelector(".ac-run-strip--browser") as HTMLElement;
    expect(browser.style.height).toBe("14px");
    expect([...browser.children].map((c) => c.getAttribute("data-kind"))).toEqual(["open", "act", "failed"]);
    expect(container.querySelectorAll(".ac-page-silhouette > i").length).toBeGreaterThan(0);
  });

  test("CriteriaPixels: a pill per criterion, done ones marked", () => {
    const { container } = render(<CriteriaPixels done={[true, false, true]} color="sky" />);
    const pills = [...container.querySelectorAll(".ac-crit-pixels > i")];
    expect(pills.map((p) => p.hasAttribute("data-done"))).toEqual([true, false, true]);
  });

  test("PlanStrip: one square per item with its state and tooltip, the plan's words on the image", () => {
    const { container } = render(
      <PlanStrip
        cells={["done", "doing", "waiting", "todo"]}
        label="1 de 4 itens prontos"
        titles={["Ler", null, "Push", null]}
      />,
    );
    const strip = within(container).getByRole("img", { name: "1 de 4 itens prontos" });
    const cells = [...strip.children];
    expect(cells.map((c) => c.getAttribute("data-cell"))).toEqual(["done", "doing", "waiting", "todo"]);
    expect(cells.map((c) => c.getAttribute("title"))).toEqual(["Ler", null, "Push", null]);
    expect(container.querySelector("canvas")).toBeNull();
  });

  test("tool levels: squares and a bar by level, the spark a smooth shape", () => {
    const { container } = render(
      <div>
        <ToolLevelStrip levels={["off", "write", "read"]} label="tools" />
        <ToolLevelBar counts={{ read: 3, approval: 1, write: 0 }} label="bar" />
        <SuggestSpark />
      </div>,
    );
    expect(container.querySelector("canvas")).toBeNull();
    expect([...container.querySelectorAll(".ac-toolpx-strip > i")].map((i) => i.getAttribute("data-level"))).toEqual([
      "read",
      "write",
      "off",
    ]);
    const bar = [...container.querySelectorAll(".ac-toolpx-bar > i")] as HTMLElement[];
    expect(bar.map((i) => [i.getAttribute("data-level"), i.style.flexGrow])).toEqual([
      ["read", "3"],
      ["approval", "1"],
    ]);
    expect(container.querySelector("svg.ac-toolpx-spark path")).toBeTruthy();
  });
});
