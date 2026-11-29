import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { EffortSlider, Locked } from "../src";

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
    const { container } = bar("medium", (v) => picked.push(v));
    const slider = within(container).getByRole("slider");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    fireEvent.keyDown(slider, { key: "End" });
    fireEvent.keyDown(slider, { key: "Home" });
    expect(picked).toEqual(["high", "low", "max", "low"]);
  });

  test("with nothing chosen it says so, and starts from the recommended level", () => {
    const picked: string[] = [];
    const { container } = bar(null, (v) => picked.push(v));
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
          onValueChange={(v) => (picked = v)}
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
