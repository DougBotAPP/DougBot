import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { Locked, MobileTabBar, type MobileTabItem, SlideToApprove, TabPanel, Tabs } from "../src";

let restoreDefaultMedia: (() => void) | null = null;
beforeEach(() => {
  restoreDefaultMedia = mockMatchMedia(false);
});
afterEach(() => {
  cleanup();
  restoreDefaultMedia?.();
  restoreDefaultMedia = null;
});

function mockMatchMedia(reduced: boolean) {
  const prev = window.matchMedia;
  window.matchMedia = ((query: string) =>
    ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
  return () => {
    window.matchMedia = prev;
  };
}

function measureButtonBox(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  Object.defineProperty(el, "offsetLeft", { configurable: true, value: rect.left });
  Object.defineProperty(el, "offsetTop", { configurable: true, value: rect.top });
  Object.defineProperty(el, "offsetWidth", { configurable: true, value: rect.width });
  Object.defineProperty(el, "offsetHeight", { configurable: true, value: rect.height });
}

describe("SlideToApprove", () => {
  test("drags past 84% threshold to confirm once and delivers the root element", () => {
    const confirmed: HTMLElement[] = [];
    const { getByRole } = render(
      <SlideToApprove
        label="Deslize para aprovar"
        pendingLabel="Aprovando…"
        confirmedLabel="Aprovado"
        data-approve="ap-1"
        onConfirm={(el) => {
          confirmed.push(el);
        }}
      />,
    );

    const slider = getByRole("slider");
    expect(slider.getAttribute("aria-label")).toBe("Deslize para aprovar");
    expect(slider.getAttribute("aria-valuemin")).toBe("0");
    expect(slider.getAttribute("aria-valuemax")).toBe("100");
    expect(slider.getAttribute("aria-valuenow")).toBe("0");
    expect(slider.getAttribute("aria-valuetext")).toBe("Deslize para aprovar");
    expect(slider.dataset.approve).toBe("ap-1");

    slider.setPointerCapture = () => {};
    const capture = spyOn(slider, "setPointerCapture");

    fireEvent.pointerDown(slider, { button: 0, pointerId: 3, clientX: 0 });
    expect(capture).toHaveBeenCalledWith(3);
    expect(slider.classList.contains("is-dragging")).toBe(true);

    // Mid-drag below threshold (60 / 160 = 0.375)
    fireEvent.pointerMove(slider, { pointerId: 3, clientX: 60 });
    expect(slider.classList.contains("is-ready")).toBe(false);
    expect(slider.getAttribute("aria-valuenow")).toBe("38");

    // Cross threshold (140 / 160 = 0.875 >= 0.84)
    fireEvent.pointerMove(slider, { pointerId: 3, clientX: 140 });
    expect(slider.classList.contains("is-ready")).toBe(true);

    fireEvent.pointerUp(slider, { pointerId: 3, clientX: 140 });
    expect(confirmed).toEqual([slider]);
    expect(slider.classList.contains("is-confirmed")).toBe(true);
    expect(slider.getAttribute("aria-valuenow")).toBe("100");
    expect(slider.getAttribute("aria-valuetext")).toBe("Aprovado");

    // Subsequent interactions after confirmation are ignored until reset
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(confirmed).toHaveLength(1);
  });

  test("early release resets, nudges, and calls onIncomplete once even if synthetic click follows", async () => {
    let confirmed = 0;
    let incomplete = 0;
    const { getByRole } = render(
      <SlideToApprove
        label="Deslize para aprovar"
        onConfirm={() => {
          confirmed += 1;
        }}
        onIncomplete={() => {
          incomplete += 1;
        }}
      />,
    );

    const slider = getByRole("slider");
    slider.setPointerCapture = () => {};

    fireEvent.pointerDown(slider, { button: 0, pointerId: 5, clientX: 10 });
    fireEvent.pointerMove(slider, { pointerId: 5, clientX: 70 });
    fireEvent.pointerUp(slider, { pointerId: 5, clientX: 70 });
    // Browser click fired immediately after pointerUp must be suppressed
    fireEvent.click(slider);

    expect(confirmed).toBe(0);
    expect(incomplete).toBe(1);
    expect(slider.getAttribute("aria-valuenow")).toBe("0");
    expect(slider.getAttribute("data-nudge")).toBe("true");

    // Let suppression timer flush, then plain click notifies once more
    await act(() => new Promise((r) => setTimeout(r, 15)));
    fireEvent.click(slider);
    expect(incomplete).toBe(2);
  });

  test("pointerCancel and lostPointerCapture abort active drags cleanly", () => {
    let confirmed = 0;
    let incomplete = 0;
    const { getByRole } = render(
      <SlideToApprove
        label="Deslize para aprovar"
        onConfirm={() => {
          confirmed += 1;
        }}
        onIncomplete={() => {
          incomplete += 1;
        }}
      />,
    );
    const slider = getByRole("slider");
    slider.setPointerCapture = () => {};

    fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 0 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 120 });
    fireEvent.pointerCancel(slider, { pointerId: 1 });
    expect(slider.classList.contains("is-dragging")).toBe(false);
    expect(slider.getAttribute("aria-valuenow")).toBe("0");

    fireEvent.pointerDown(slider, { button: 0, pointerId: 2, clientX: 0 });
    fireEvent.pointerMove(slider, { pointerId: 2, clientX: 150 });
    fireEvent.lostPointerCapture(slider, { pointerId: 2 });
    expect(slider.classList.contains("is-dragging")).toBe(false);
    expect(confirmed).toBe(0);
    expect(incomplete).toBe(0);
  });

  test("supports full keyboard controls: Enter, Space, End, Arrow steps, Home, Escape, and blur reset", () => {
    let confirms = 0;
    const { getByRole, unmount } = render(
      <SlideToApprove
        label="Deslize para enviar"
        ariaLabel="Confirmar envio da mensagem"
        onConfirm={() => {
          confirms += 1;
        }}
      />,
    );

    const slider = getByRole("slider");
    expect(slider.getAttribute("aria-label")).toBe("Confirmar envio da mensagem");

    // ArrowRight steps by 25%, ArrowLeft decrements, Home resets
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.getAttribute("aria-valuenow")).toBe("25");
    fireEvent.keyDown(slider, { key: "ArrowUp" });
    expect(slider.getAttribute("aria-valuenow")).toBe("50");
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(slider.getAttribute("aria-valuenow")).toBe("25");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(slider.getAttribute("aria-valuenow")).toBe("0");

    // Escape and blur reset partial progress
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider.getAttribute("aria-valuenow")).toBe("25");
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(slider.getAttribute("aria-valuenow")).toBe("0");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.blur(slider);
    expect(slider.getAttribute("aria-valuenow")).toBe("0");

    // Four right arrows confirm at 100%
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(confirms).toBe(1);
    unmount();

    // Enter confirms directly (repeat ignored)
    let enterCalls = 0;
    const r2 = render(
      <SlideToApprove
        label="Aprovar"
        onConfirm={() => {
          enterCalls += 1;
        }}
      />,
    );
    fireEvent.keyDown(r2.getByRole("slider"), { key: "Enter", repeat: true });
    expect(enterCalls).toBe(0);
    fireEvent.keyDown(r2.getByRole("slider"), { key: "Enter" });
    expect(enterCalls).toBe(1);
    r2.unmount();

    // Space confirms directly
    let spaceCalls = 0;
    const r3 = render(
      <SlideToApprove
        label="Aprovar"
        onConfirm={() => {
          spaceCalls += 1;
        }}
      />,
    );
    fireEvent.keyDown(r3.getByRole("slider"), { key: " " });
    expect(spaceCalls).toBe(1);
    r3.unmount();

    // End confirms directly
    let endCalls = 0;
    const r4 = render(
      <SlideToApprove
        label="Aprovar"
        onConfirm={() => {
          endCalls += 1;
        }}
      />,
    );
    fireEvent.keyDown(r4.getByRole("slider"), { key: "End" });
    expect(endCalls).toBe(1);
  });

  test("honors disabled, pending, and Locked guards", () => {
    let calls = 0;
    let incomplete = 0;
    const renderGuarded = (props: { disabled?: boolean; pending?: boolean; locked?: boolean }) => (
      <Locked when={Boolean(props.locked)}>
        <SlideToApprove
          label="Deslize para apagar"
          pendingLabel="Apagando…"
          tone="danger"
          size="md"
          block
          disabled={props.disabled}
          pending={props.pending}
          onConfirm={() => {
            calls += 1;
          }}
          onIncomplete={() => {
            incomplete += 1;
          }}
        />
      </Locked>
    );

    const { getByRole, rerender } = render(renderGuarded({ disabled: true }));
    const slider = getByRole("slider");
    expect(slider.className).toContain("ac-slide--danger");
    expect(slider.className).toContain("ac-slide--md");
    expect(slider.className).toContain("ac-slide--block");
    expect(slider.className).toContain("is-disabled");
    expect(slider.getAttribute("tabindex")).toBe("-1");
    expect(slider.getAttribute("aria-disabled")).toBe("true");

    fireEvent.keyDown(slider, { key: "Enter" });
    fireEvent.click(slider);
    expect(calls).toBe(0);
    expect(incomplete).toBe(0);

    // Locked context also disables the slider
    rerender(renderGuarded({ locked: true }));
    expect(getByRole("slider").classList.contains("is-disabled")).toBe(true);
    fireEvent.pointerDown(getByRole("slider"), { button: 0, pointerId: 1, clientX: 0 });
    expect(getByRole("slider").classList.contains("is-dragging")).toBe(false);

    // Pending shows pendingLabel, spinner, aria-busy, and resets when pending becomes false
    rerender(renderGuarded({ pending: true }));
    const busySlider = getByRole("slider");
    expect(busySlider.classList.contains("is-pending")).toBe(true);
    expect(busySlider.getAttribute("aria-busy")).toBe("true");
    expect(busySlider.getAttribute("aria-valuetext")).toBe("Apagando…");
    expect(busySlider.querySelector(".ac-slide__spinner")).not.toBeNull();

    rerender(renderGuarded({ pending: false }));
    expect(getByRole("slider").getAttribute("aria-valuenow")).toBe("0");
    fireEvent.keyDown(getByRole("slider"), { key: "Enter" });
    expect(calls).toBe(1);
  });

  test("handles rejected async onConfirm by resetting for immediate retry", async () => {
    let fail = true;
    let attempts = 0;
    const { getByRole } = render(
      <SlideToApprove
        label="Deslize para aprovar"
        pendingLabel="Aprovando…"
        onConfirm={() => {
          attempts += 1;
          return fail ? Promise.reject(new Error("boom")) : Promise.resolve();
        }}
      />,
    );

    const slider = getByRole("slider");
    fireEvent.keyDown(slider, { key: "Enter" });
    expect(slider.classList.contains("is-pending")).toBe(true);

    // Wait for microtask rejection to settle
    await act(() => Promise.resolve());
    expect(attempts).toBe(1);
    expect(slider.classList.contains("is-pending")).toBe(false);
    expect(slider.classList.contains("is-confirmed")).toBe(false);
    expect(slider.getAttribute("aria-valuenow")).toBe("0");

    // Retry now succeeds
    fail = false;
    fireEvent.keyDown(slider, { key: "Enter" });
    await act(() => Promise.resolve());
    expect(attempts).toBe(2);
    expect(slider.classList.contains("is-confirmed")).toBe(true);
  });

  test("respects prefers-reduced-motion by disabling stretch and nudge", () => {
    const restore = mockMatchMedia(true);
    try {
      const { getByRole } = render(<SlideToApprove label="Deslize" onConfirm={() => {}} />);
      const slider = getByRole("slider");
      slider.setPointerCapture = () => {};

      fireEvent.click(slider);
      expect(slider.getAttribute("data-nudge")).toBeNull();

      fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientX: 0 });
      fireEvent.pointerMove(slider, { pointerId: 1, clientX: 80 });
      expect(slider.style.getPropertyValue("--slide-sx")).toBe("1.0000");
      expect(slider.style.getPropertyValue("--slide-sy")).toBe("1.0000");
    } finally {
      restore();
    }
  });
});

describe("Tabs lens and MobileTabBar gliding", () => {
  test("Tabs with lens places .ac-tabs__lens last inside tablist and sets data-gliding on switch", async () => {
    function Demo() {
      const [tab, setTab] = useState<"waiting" | "history">("waiting");
      return (
        <Tabs
          value={tab}
          onValueChange={setTab}
          lens
          lensKey="test-tabs"
          label="Abas"
          items={[
            { value: "waiting", label: "Pendentes" },
            { value: "history", label: "Histórico" },
          ]}
        >
          <TabPanel value="waiting">A</TabPanel>
          <TabPanel value="history">B</TabPanel>
        </Tabs>
      );
    }

    const { container, getAllByRole, getByRole } = render(<Demo />);
    const list = getByRole("tablist");
    expect(list.classList.contains("ac-tabs--lens")).toBe(true);
    const tabs = getAllByRole("tab");
    const [tab0, tab1] = tabs;
    if (!tab0 || !tab1) throw new Error("expected two tabs");
    const lens = container.querySelector(".ac-tabs__lens") as HTMLElement;
    expect(lens).not.toBeNull();
    expect(lens.getAttribute("aria-hidden")).toBe("true");
    // Keep :first-child CSS targeting the first tab, never the decorative lens
    expect(list.firstElementChild).toBe(tab0);
    expect(list.lastElementChild).toBe(lens);

    measureButtonBox(tab0, { left: 0, top: 4, width: 92, height: 34 });
    measureButtonBox(tab1, { left: 96, top: 4, width: 88, height: 34 });

    // Switch tab via pointer mousedown (Radix Tabs activation) to populate lens measurements and trigger gliding
    await act(async () => {
      fireEvent.mouseDown(tab1, { button: 0 });
    });
    expect(list.classList.contains("has-lens")).toBe(true);
    expect(lens.getAttribute("data-ready")).toBe("true");
    expect(lens.style.getPropertyValue("--lens-x")).toBe("96px");
    expect(lens.style.getPropertyValue("--lens-w")).toBe("88px");

    // Switching back triggers glide when previous rect exists
    await act(async () => {
      fireEvent.mouseDown(tab0, { button: 0 });
    });
    expect(lens.getAttribute("data-gliding")).toBe("true");
    expect(lens.style.getPropertyValue("--lens-x")).toBe("0px");

    const tabEnd = new Event("transitionend", { bubbles: true });
    Object.defineProperty(tabEnd, "propertyName", { value: "transform" });
    fireEvent(lens, tabEnd);
    expect(lens.getAttribute("data-gliding")).toBeNull();
  });

  test("MobileTabBar sets data-gliding on active place transitions", () => {
    const mkItems = (activeId: string): MobileTabItem[] => [
      { id: "chat", label: "Chat", glyph: "chat", href: "#chat", active: activeId === "chat" },
      { id: "decisions", label: "Decisões", glyph: "decisions", href: "#dec", active: activeId === "decisions" },
    ];

    const { container, rerender } = render(<MobileTabBar label="Lugares" items={mkItems("chat")} />);
    const indicator = container.querySelector(".ac-tabbar__indicator") as HTMLElement;
    expect(indicator.getAttribute("data-active")).toBe("true");
    expect(indicator.getAttribute("data-gliding")).toBeNull();

    rerender(<MobileTabBar label="Lugares" items={mkItems("decisions")} />);
    expect(indicator.getAttribute("data-gliding")).toBe("true");

    const barEnd = new Event("transitionend", { bubbles: true });
    Object.defineProperty(barEnd, "propertyName", { value: "transform" });
    fireEvent(indicator, barEnd);
    expect(indicator.getAttribute("data-gliding")).toBeNull();
  });
});
