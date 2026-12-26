import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import {
  Composer,
  type ComposerWorking,
  DOUG_LOGO_URL,
  PIXEL_ART,
  PixelDone,
  PixelFail,
  PixelStop,
  PlaceScene,
  pixelCell,
} from "../src";

afterEach(() => cleanup());

const body = () => within(document.body);

describe("pixel marks", () => {
  test("pixelCell: the spinner's rule (cell = size / n, gap = max(1, round(cell × .14)))", () => {
    expect(pixelCell(14, 3)).toEqual({ cell: 14 / 3, gap: 1, inner: 4 });
    expect(pixelCell(24, 3)).toEqual({ cell: 8, gap: 1, inner: 7 });
    expect(pixelCell(32, 3)).toEqual({ cell: 32 / 3, gap: 1, inner: 10 });
    expect(pixelCell(13, 2)).toEqual({ cell: 6.5, gap: 1, inner: 6 });
    expect(pixelCell(40, 2)).toEqual({ cell: 20, gap: 3, inner: 17 });
  });

  test("PixelDone: one pixel the size of the center cell, decorative unless labeled", () => {
    const { container, rerender } = render(<PixelDone size={14} />);
    const mark = container.querySelector(".ac-pixdone") as HTMLElement;
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.style.getPropertyValue("--px")).toBe("4px");
    // Its size for the aim at the capitals' middle in a line of text.
    expect(mark.style.getPropertyValue("--mark-size")).toBe("14px");
    rerender(<PixelDone label="Feito" />);
    expect(body().getByRole("img", { name: "Feito" })).toBeTruthy();
  });

  test("PixelStop: one rounded square; animated while working, dim when stopped", () => {
    const { container, rerender } = render(<PixelStop animated />);
    const mark = container.querySelector(".ac-pixstop") as HTMLElement;
    expect(mark.querySelectorAll("span")).toHaveLength(1);
    expect(mark.style.getPropertyValue("--stop-side")).toBe("10px");
    expect(mark.style.getPropertyValue("--mark-size")).toBe("13px");
    expect(mark.hasAttribute("data-animated")).toBe(true);
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    rerender(<PixelStop dim />);
    const still = container.querySelector(".ac-pixstop") as HTMLElement;
    expect(still.hasAttribute("data-animated")).toBe(false);
    expect(still.hasAttribute("data-dim")).toBe(true);
  });

  test("PixelDone and PixelFail use smooth rounded marks (border-radius: 999px) in CSS", async () => {
    const { container, rerender } = render(<PixelFail size={14} />);
    const fail = container.querySelector(".ac-pixfail") as HTMLElement;
    expect(fail.getAttribute("aria-hidden")).toBe("true");
    expect(fail.style.getPropertyValue("--px")).toBe("4px");
    expect(fail.style.getPropertyValue("--px-gap")).toBe("1px");
    rerender(<PixelFail label="Falhou" />);
    expect(body().getByRole("img", { name: "Falhou" })).toBeTruthy();

    const css = await Bun.file(new URL("../src/styles/components.css", import.meta.url).pathname).text();
    const doneRule = /\.ac-pixdone::before \{([^}]*)\}/.exec(css)?.[1] ?? "";
    const failRule = /\.ac-pixfail::before,\s*\.ac-pixfail::after \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(doneRule).toContain("border-radius: 999px;");
    expect(failRule).toContain("border-radius: 999px;");
    for (const sel of [".ac-computer", ".ac-toolpx-ask", ".ac-searchpx", ".ac-sticker", ".ac-rolemark"]) {
      const rule = new RegExp(`(^|\\n)${sel.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[2] ?? "";
      expect(rule).not.toContain("image-rendering: pixelated");
    }
  });

  test("PlaceScene cloud, hosting trail, FactStrip frame, and widgets drop residual pixel art", async () => {
    const { container } = render(<PlaceScene place="cloud" />);
    expect(container.querySelector(".ac-place__brand img")?.getAttribute("src")).toBe(DOUG_LOGO_URL);
    const cloud = container.querySelector(".ac-place__cloud");
    expect(cloud).not.toBeNull();
    if (!PIXEL_ART) {
      expect(cloud?.getAttribute("shape-rendering")).toBeNull();
      expect(cloud?.querySelectorAll("rect")).toHaveLength(0);
    }

    const componentsCss = await Bun.file(new URL("../src/styles/components.css", import.meta.url).pathname).text();
    const trailRule = /(^|\n)\.ac-hosting__trail i \{([^}]*)\}/.exec(componentsCss)?.[2] ?? "";
    expect(trailRule).toContain("border-radius: 999px;");
    const factsIconRule = /(^|\n)\.ac-facts__icon \{([^}]*)\}/.exec(componentsCss)?.[2] ?? "";
    expect(factsIconRule).toContain("box-shadow: inset 0 0 0 1px var(--fact-frame);");
    expect(componentsCss).not.toContain("--fact-frame-mask");
    expect(componentsCss).not.toContain(".ac-facts__icon::before");

    const widgetsCss = await Bun.file(new URL("../src/styles/widgets.css", import.meta.url).pathname).text();
    const spotRule = /(^|\n)\.wb-spot \{([^}]*)\}/.exec(widgetsCss)?.[2] ?? "";
    expect(spotRule).toContain("border: 1.5px dashed");
    expect(spotRule).not.toContain("repeating-conic-gradient");
    expect(spotRule).not.toContain("image-rendering: pixelated");
    for (const sel of [".wg__sweep::before", ".ac-dline__area", ".wk-bar__b", ".wk-goal__fill", ".wk-build__dither"]) {
      const rule = new RegExp(`(^|\\n)${sel.replace(".", "\\.")} \\{([^}]*)\\}`).exec(widgetsCss)?.[2] ?? "";
      expect(rule).not.toContain("image-rendering: pixelated");
    }
  });
});

describe("Composer while an agent works", () => {
  function Box({
    initial = "",
    working,
    agentBusy = Boolean(working),
    sent,
  }: {
    initial?: string;
    working: ComposerWorking | null;
    /** The app gives it while an agent works (default: with `working`). */
    agentBusy?: boolean;
    sent: Array<[string, { interrupt?: boolean } | undefined]>;
  }) {
    const [value, setValue] = useState(initial);
    return (
      <Composer
        value={value}
        onChange={setValue}
        onSend={(text, opts) => {
          sent.push([text, opts]);
          setValue("");
        }}
        label="Mensagem"
        sendLabel="Enviar"
        working={working}
        agentBusy={agentBusy}
      />
    );
  }

  test("empty box: send becomes stop; a click stops right away, Esc never does", async () => {
    let stops = 0;
    const sent: Array<[string, { interrupt?: boolean } | undefined]> = [];
    render(<Box working={{ stopLabel: "Parar o Theo", onStop: () => stops++ }} sent={sent} />);
    const stop = body().getByRole("button", { name: "Parar o Theo" });
    expect(stop.getAttribute("data-mode")).toBe("stop");
    expect(stop.hasAttribute("disabled")).toBe(false);
    await act(async () => fireEvent.click(stop));
    expect(stops).toBe(1);
    await act(async () => fireEvent.keyDown(body().getByRole("textbox", { name: "Mensagem" }), { key: "Escape" }));
    expect(stops).toBe(1);
    expect(sent).toHaveLength(0);
  });

  test("with text: no row of options above the box; Enter joins, Ctrl+Enter stops and sends", async () => {
    const sent: Array<[string, { interrupt?: boolean } | undefined]> = [];
    let stops = 0;
    const working = { stopLabel: "Parar o Theo", onStop: () => stops++ };
    render(<Box initial="separa por aparelho" working={working} sent={sent} />);
    const box = body().getByRole("textbox", { name: "Mensagem" });
    expect(body().queryByRole("radiogroup")).toBeNull();
    expect(body().getByRole("button", { name: "Enviar" }).getAttribute("data-mode")).toBe("send");
    // The dedicated stop control stays visible beside Send while there is a draft (doug-0226).
    const stop = body().getByRole("button", { name: "Parar o Theo" });
    expect(stop.getAttribute("data-mode")).toBe("stop");
    await act(async () => fireEvent.click(stop));
    expect(stops).toBe(1);
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    expect(sent.at(-1)).toEqual(["separa por aparelho", { interrupt: false }]);

    await act(async () => fireEvent.change(box, { target: { value: "para tudo" } }));
    await act(async () => fireEvent.keyDown(box, { key: "Enter", ctrlKey: true }));
    expect(sent.at(-1)).toEqual(["para tudo", { interrupt: true }]);
  });

  test("stop stays visible beside Send with a draft and when its conversation pane has one too", async () => {
    let stops = 0;
    const sent: Array<[string, { interrupt?: boolean } | undefined]> = [];
    render(
      <Box
        initial="rascunho"
        working={{ stopLabel: "Parar o Theo", onStop: () => stops++, stopInPane: true }}
        sent={sent}
      />,
    );
    expect(body().getByRole("button", { name: "Enviar" })).toBeTruthy();
    const stop = body().getByRole("button", { name: "Parar o Theo" });
    expect(stop.hasAttribute("data-mode")).toBe(true);
    await act(async () => fireEvent.click(stop));
    expect(stops).toBe(1);
  });

  test("without an agent at work: sends as before, no second argument", async () => {
    const sent: Array<[string, { interrupt?: boolean } | undefined]> = [];
    render(<Box initial="oi" working={null} sent={sent} />);
    await act(async () => fireEvent.keyDown(body().getByRole("textbox", { name: "Mensagem" }), { key: "Enter" }));
    expect(sent).toEqual([["oi", undefined]]);
  });

  test("someone who may not stop the agent still sends either way; there is just no stop button", async () => {
    const sent: Array<[string, { interrupt?: boolean } | undefined]> = [];
    render(<Box working={null} agentBusy sent={sent} />);
    const box = body().getByRole("textbox", { name: "Mensagem" });
    // Empty box: the button sends (dim), it never turns into stop.
    expect(body().getByRole("button", { name: "Enviar" }).getAttribute("data-mode")).toBe("send");
    await act(async () => fireEvent.change(box, { target: { value: "para e olha isso" } }));
    await act(async () => fireEvent.keyDown(box, { key: "Enter", ctrlKey: true }));
    expect(sent.at(-1)).toEqual(["para e olha isso", { interrupt: true }]);
    await act(async () => fireEvent.change(box, { target: { value: "junta" } }));
    await act(async () => fireEvent.keyDown(box, { key: "Enter" }));
    expect(sent.at(-1)).toEqual(["junta", { interrupt: false }]);
  });
});
