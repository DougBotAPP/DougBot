import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { EffortPixels, EffortSlider, Locked } from "../src";

const steps = [
  { value: "low", label: "Baixo" },
  { value: "medium", label: "Médio" },
  { value: "high", label: "Alto" },
  { value: "max", label: "Máximo" },
];

const bar = (value: string | null, onValueChange: (v: string) => void = () => {}) =>
  render(
    <EffortSlider
      value={value}
      onValueChange={onValueChange}
      steps={steps}
      label="Esforço"
      faster="Mais rápido"
      smarter="Mais inteligente"
      recommended="medium"
      recommendedLabel="Recomendado"
      galaxy="max"
      unset="Padrão do modelo"
    />,
  );

afterEach(cleanup);

describe("the effort bar", () => {
  test("names the level, both ends and the recommended one", () => {
    const { container } = bar("high");
    const slider = within(container).getByRole("slider");
    expect(slider.getAttribute("aria-valuetext")).toBe("Alto");
    expect(slider.getAttribute("aria-valuenow")).toBe("3");
    expect(container.querySelector(".ac-effortbar__value")?.textContent).toBe("Alto");
    expect(container.textContent).toContain("Mais rápido");
    expect(container.textContent).toContain("Mais inteligente");
    expect(container.textContent).toContain("Recomendado");
    expect(container.querySelector(".ac-effortbar--galaxy")).toBeNull();
  });

  test("the top level turns the bar into a galaxy", () => {
    const { container } = bar("max");
    expect(container.querySelector(".ac-effortbar--galaxy")).not.toBeNull();
  });

  test("arrows, Home and End move one level, to the first and to the last", () => {
    const picked: string[] = [];
    const { container } = bar("medium", (v) => void picked.push(v));
    const slider = within(container).getByRole("slider");
    for (const key of ["ArrowRight", "ArrowLeft", "End", "Home"]) fireEvent.keyDown(slider, { key });
    expect(picked).toEqual(["high", "low", "max", "low"]);
  });

  // Dragged with the pointer, on a bar 400 wide (the canvas spills past it on both sides).
  const drag = (container: HTMLElement, x: number) => {
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, width: 400, top: 0, height: 40, right: 400, bottom: 40 }) as DOMRect;
    const slider = within(container).getByRole("slider");
    fireEvent.pointerDown(slider, { clientX: 200, pointerId: 1 });
    fireEvent.pointerMove(slider, { clientX: x, pointerId: 1 });
    fireEvent.pointerUp(slider, { clientX: x, pointerId: 1 });
  };
  const props = {
    steps,
    label: "Esforço",
    faster: "Mais rápido",
    smarter: "Mais inteligente",
  };
  const said = (c: HTMLElement) => within(c).getByRole("slider").getAttribute("aria-valuetext");

  test("a level let go of stays while it saves, whatever lands before the last save", async () => {
    const picked: string[] = [];
    const ends: (() => void)[] = [];
    const save = (v: string) => {
      picked.push(v);
      return new Promise<void>((end) => ends.push(end));
    };
    const { container, rerender } = render(<EffortSlider {...props} value="low" onValueChange={save} />);
    drag(container, 400);
    expect(said(container)).toBe("Máximo");
    // Back to the level still saved, while the first save runs: it is asked too, or the first would win.
    drag(container, 0);
    expect(said(container)).toBe("Baixo");
    expect(picked).toEqual(["max", "low"]);
    // The first save lands late, value and all: the bar doesn't move.
    rerender(<EffortSlider {...props} value="max" onValueChange={save} />);
    await act(async () => ends[0]?.());
    expect(said(container)).toBe("Baixo");
    rerender(<EffortSlider {...props} value="low" onValueChange={save} />);
    await act(async () => ends[1]?.());
    expect(said(container)).toBe("Baixo");
  });

  test("the ramp holds its level the same way", async () => {
    const picked: string[] = [];
    const ends: (() => void)[] = [];
    const save = (v: string) => {
      picked.push(v);
      return new Promise<void>((end) => ends.push(end));
    };
    const { container, rerender } = render(
      <EffortPixels steps={steps} label="Esforço" value="low" onValueChange={save} />,
    );
    const ramp = within(container).getByRole("slider");
    fireEvent.keyDown(ramp, { key: "ArrowRight" });
    fireEvent.keyDown(ramp, { key: "ArrowLeft" });
    expect(picked).toEqual(["medium", "low"]);
    rerender(<EffortPixels steps={steps} label="Esforço" value="medium" onValueChange={save} />);
    await act(async () => ends[0]?.());
    expect(said(container)).toBe("Baixo");
    rerender(<EffortPixels steps={steps} label="Esforço" value="low" onValueChange={save} />);
    await act(async () => ends[1]?.());
    expect(said(container)).toBe("Baixo");
  });

  test("a save that failed leaves the bar at the saved level", async () => {
    let fail = () => {};
    const { container } = render(
      <EffortSlider
        {...props}
        value="low"
        onValueChange={() => new Promise((_, no) => (fail = () => no(new Error("x"))))}
      />,
    );
    drag(container, 400);
    expect(said(container)).toBe("Máximo");
    await act(async () => fail());
    expect(said(container)).toBe("Baixo");
  });

  test("with nothing chosen it says so, and starts from the recommended level", () => {
    const picked: string[] = [];
    const { container } = bar(null, (v) => void picked.push(v));
    const slider = within(container).getByRole("slider");
    expect(slider.getAttribute("aria-valuetext")).toBe("Padrão do modelo");
    expect(container.querySelector("[data-unset]")).not.toBeNull();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(picked).toEqual(["high"]);
  });

  test("inside Locked its keys are off", () => {
    let picked = "";
    const { container } = render(
      <Locked when>
        <EffortSlider
          value="low"
          onValueChange={(v) => {
            picked = v;
          }}
          steps={steps}
          label="Esforço"
          faster="Mais rápido"
          smarter="Mais inteligente"
        />
      </Locked>,
    );
    const slider = within(container).getByRole("slider");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(picked).toBe("");
    expect(slider.tabIndex).toBe(-1);
  });
});
