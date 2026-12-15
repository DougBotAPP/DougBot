import { afterEach, expect, mock, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { DougMark, DougVoiceHalo } from "../src";

afterEach(() => cleanup());

test("the halo is decorative and leaves the original logo and its button interactive", () => {
  const press = mock(() => {});
  const { container } = render(
    <DougVoiceHalo active level={0.42} className="call">
      <button type="button" onClick={press}>
        <DougMark label="Doug" size={32} />
      </button>
    </DougVoiceHalo>,
  );
  const rays = container.querySelector(".call svg");
  expect(rays?.getAttribute("aria-hidden")).toBe("true");
  expect(rays?.getAttribute("focusable")).toBe("false");
  expect(within(container).getAllByRole("img")).toHaveLength(1);
  fireEvent.click(within(container).getByRole("button", { name: "Doug" }));
  expect(press).toHaveBeenCalledTimes(1);
});

test("invalid and inactive levels are silent, and updates keep the logo mounted", () => {
  const view = (level: number, active = true) => (
    <DougVoiceHalo active={active} level={level}>
      <DougMark size={24} />
    </DougVoiceHalo>
  );
  const { container, rerender } = render(view(0.42));
  const halo = container.querySelector<HTMLElement>(".ac-voice-halo");
  const logo = container.querySelector("img");
  const power = () => halo?.style.getPropertyValue("--voice-level");
  expect(halo?.hasAttribute("data-active")).toBe(true);
  expect(power()).toBe("0.42");
  rerender(view(2));
  expect(power()).toBe("1");
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    rerender(view(invalid));
    expect(power()).toBe("0");
  }
  rerender(view(1, false));
  expect(power()).toBe("0");
  expect(halo?.hasAttribute("data-active")).toBe(false);
  expect(container.querySelector("img")).toBe(logo);
});
