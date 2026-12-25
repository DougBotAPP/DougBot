import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, render } from "@testing-library/react";
import {
  assignDougColors,
  DOUG_COLOR_HEX,
  DOUG_COLORS,
  DougTileLogo,
  defaultDougColorForOrg,
  dougLogoSvg,
  dougLogoUrl,
  isDougColor,
} from "../src";

afterEach(() => cleanup());

const ids = (n: number) =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

describe("Doug Central's colors", () => {
  test("the palette is the eight icon colors, in the official order", () => {
    expect([...DOUG_COLORS]).toEqual(["green", "pink", "orange", "violet", "cyan", "blue", "yellow", "white"]);
    for (const c of DOUG_COLORS) expect(DOUG_COLOR_HEX[c]).toMatch(/^#[0-9A-F]{6}$/);
    expect(isDougColor("pink")).toBe(true);
    expect(isDougColor("purple")).toBe(false);
    expect(isDougColor(undefined)).toBe(false);
  });

  test("the default follows the index, then a stable pick by id past eight", () => {
    expect(defaultDougColorForOrg("a", 0)).toBe("green");
    expect(defaultDougColorForOrg("a", 1)).toBe("pink");
    expect(defaultDougColorForOrg("a", 7)).toBe("white");
    const far = defaultDougColorForOrg("some-workspace", 12);
    expect(DOUG_COLORS).toContain(far);
    expect(defaultDougColorForOrg("some-workspace", 40)).toBe(far);
    expect(defaultDougColorForOrg("some-workspace", -1)).toBe(far);
  });

  test("up to eight workspaces never share a color, chosen ones included", () => {
    const list = ids(8).map((orgId, i) => ({ orgId, chosen: i === 5 ? "green" : null }));
    const colors = assignDougColors(list);
    expect(new Set([...colors.values()].map((c) => c.color)).size).toBe(8);
    expect(colors.get(list[5]?.orgId ?? "")).toEqual({ color: "green", chosen: true });
    // The first one would have been green: it takes the first color nobody has.
    expect(colors.get(list[0]?.orgId ?? "")).toEqual({ color: "pink", chosen: false });
  });

  test("an unknown chosen color is ignored, and the result is the same on every call", () => {
    const list = ids(3).map((orgId) => ({ orgId, chosen: "purple" }));
    const a = assignDougColors(list);
    const b = assignDougColors(list);
    expect([...a.values()]).toEqual([...b.values()]);
    expect([...a.values()].map((v) => v.color)).toEqual(["green", "pink", "orange"]);
    expect([...a.values()].every((v) => !v.chosen)).toBe(true);
  });

  test("past eight every workspace still gets a palette color", () => {
    const colors = assignDougColors(ids(11).map((orgId) => ({ orgId })));
    expect(colors.size).toBe(11);
    for (const c of colors.values()) expect(DOUG_COLORS).toContain(c.color);
  });

  test("each color's logo is the official drawing in that glass", () => {
    for (const c of DOUG_COLORS) {
      const svg = dougLogoSvg(c);
      expect(svg.startsWith("<svg")).toBe(true);
      expect(svg).toContain(DOUG_COLOR_HEX[c]);
    }
    expect(dougLogoUrl("pink")).toBe(dougLogoUrl("pink"));
    expect(dougLogoUrl("pink").startsWith("data:image/svg+xml;utf8,")).toBe(true);
  });
});

describe("DougTileLogo", () => {
  test("draws the colored logo, decorative without a label", () => {
    const { container } = render(<DougTileLogo color="violet" size={48} />);
    const tile = container.querySelector(".db-doug-tile") as HTMLElement;
    expect(tile.dataset.color).toBe("violet");
    expect(tile.getAttribute("aria-hidden")).toBe("true");
    expect(tile.querySelector("img")?.getAttribute("src")).toBe(dougLogoUrl("violet"));
    expect(tile.querySelector(".db-doug-tile__live")).toBeNull();
  });

  test("names itself with a label and shows the working ring when live", () => {
    const { getByRole, container } = render(<DougTileLogo color="cyan" live label="Doug de Acme" />);
    expect(getByRole("img", { name: "Doug de Acme" })).toBeTruthy();
    expect(container.querySelector(".db-doug-tile--live .db-doug-tile__live")).not.toBeNull();
  });

  test("an unknown color falls back to the brand's green", () => {
    const { container } = render(<DougTileLogo color={"purple" as never} />);
    expect((container.querySelector(".db-doug-tile") as HTMLElement).dataset.color).toBe("green");
  });
});
