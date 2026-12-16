import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_WIDGET_OPACITY,
  type WidgetBridgeApi,
  type WidgetOpacity,
  type WidgetSurfaceState,
} from "../electron/shared/home-widgets";
import { WidgetSurface } from "../src/widget/WidgetSurface";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function stateWith(opacity: WidgetOpacity = DEFAULT_WIDGET_OPACITY): WidgetSurfaceState {
  return {
    widgetId: "w1",
    orgId: "o1",
    server: "http://127.0.0.1:8487",
    title: "Teste",
    icon: "widgets",
    active: true,
    status: "loading",
    snapshot: null,
    state: {},
    stateRev: 0,
    queueCount: 0,
    syncing: false,
    offline: false,
    error: null,
    syncedAt: null,
    size: "m",
    theme: "dark",
    pinned: false,
    opacity,
    answer: null,
    questionCount: 0,
    questionLimit: 30,
  };
}

interface Harness {
  container: HTMLDivElement;
  calls: Array<{ cmd: string; args: Record<string, unknown> }>;
  unmount: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function renderSurface(opacity: WidgetOpacity = DEFAULT_WIDGET_OPACITY): Promise<Harness> {
  let current = stateWith(opacity);
  const listeners = new Set<(next: WidgetSurfaceState) => void>();
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const bridge: WidgetBridgeApi = {
    invoke: async (cmd, args = {}) => {
      calls.push({ cmd, args });
      if (cmd === "state") return current;
      if (cmd === "management" && args.action === "setOpacity") {
        const next = args.opacity as WidgetOpacity;
        current = { ...current, opacity: { ...next } };
        for (const listener of listeners) listener(current);
        return { widget: {} };
      }
      return {};
    },
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget = bridge;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget;
  };
  cleanups.push(unmount);
  await act(async () => {
    root.render((<WidgetSurface />) as ReactNode);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  return { container, calls, unmount };
}

async function flush(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    (b.textContent ?? "").includes(text),
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

function setRangeValue(input: HTMLInputElement, value: number) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, String(value));
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

test("opacity sheet exposes Normal, Inteligente and Manual with labelled sliders and keyboard support", async () => {
  const view = await renderSurface();
  const menu = view.container.querySelector<HTMLButtonElement>('button[aria-label="Gerir widget"]');
  expect(menu).toBeTruthy();
  await act(async () => menu?.click());
  expect(view.container.querySelector(".manage__title")?.textContent).toBe("Gerir widget");
  const opacityItem = buttonByText(view.container, "Opacidade");
  expect(opacityItem.textContent).toContain("Normal · 100%");
  await act(async () => opacityItem.click());

  expect(view.container.querySelector(".manage__title")?.textContent).toBe("Opacidade");
  const modes = [...view.container.querySelectorAll<HTMLButtonElement>(".manage__mode")];
  expect(modes.map((m) => m.textContent)).toEqual(["Normal", "Inteligente", "Manual"]);
  expect(modes[0]?.getAttribute("aria-pressed")).toBe("true");
  expect(view.container.textContent).toContain("Normal: 100% opaco");

  // Manual: slider 30..100, real-time persist, keyboard arrows/Home/End.
  await act(async () => modes[2]?.click());
  const manual = view.container.querySelector<HTMLInputElement>("#opacity-manual");
  expect(manual).toBeTruthy();
  expect(manual?.type).toBe("range");
  expect(manual?.min).toBe("30");
  expect(manual?.max).toBe("100");
  expect(manual?.value).toBe("100");
  expect(manual?.getAttribute("aria-label")).toBe("Opacidade manual");
  expect(view.container.querySelector(".opacity-value")?.textContent).toBe("100%");

  await act(async () => {
    if (manual) setRangeValue(manual, 40);
  });
  await flush();
  const shell = view.container.querySelector<HTMLElement>(".widget-shell");
  expect(shell?.dataset.opacityMode).toBe("manual");
  expect(shell?.style.getPropertyValue("--widget-opacity")).toBe("0.4");
  expect(view.container.querySelector(".opacity-value")?.textContent).toBe("40%");
  const manualCall = view.calls.filter((c) => c.cmd === "management" && c.args.action === "setOpacity").at(-1);
  expect(manualCall?.args.opacity).toEqual({ mode: "manual", value: 0.4, smartIdle: 0.55 });

  await act(async () => {
    manual?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(view.container.querySelector<HTMLInputElement>("#opacity-manual")?.value).toBe("41");
  await act(async () => {
    view.container
      .querySelector<HTMLInputElement>("#opacity-manual")
      ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  });
  expect(view.container.querySelector<HTMLInputElement>("#opacity-manual")?.value).toBe("30");
  await act(async () => {
    view.container
      .querySelector<HTMLInputElement>("#opacity-manual")
      ?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  });
  expect(view.container.querySelector<HTMLInputElement>("#opacity-manual")?.value).toBe("100");

  // Smart: resting slider 30..85, default 55%, live preview swatch.
  const smartButton = [...view.container.querySelectorAll<HTMLButtonElement>(".manage__mode")].find(
    (b) => b.textContent === "Inteligente",
  );
  await act(async () => smartButton?.click());
  const smart = view.container.querySelector<HTMLInputElement>("#opacity-smart-idle");
  expect(smart?.min).toBe("30");
  expect(smart?.max).toBe("85");
  expect(smart?.value).toBe("55");
  expect(smart?.getAttribute("aria-label")).toBe("Opacidade em repouso");
  const ghost = view.container.querySelector<HTMLElement>(".opacity-preview__ghost");
  expect(ghost?.style.opacity).toBe("0.55");
  expect(view.container.querySelector(".opacity-preview__txt")?.textContent).toContain("55%");
  expect(view.container.textContent).toContain("Inteligente");
  // While the sheet is open the card stays 100% (interacting), preview shows resting opacity.
  expect(view.container.querySelector<HTMLElement>(".widget-shell")?.style.getPropertyValue("--widget-opacity")).toBe(
    "1",
  );
  await act(async () => {
    if (smart) setRangeValue(smart, 60);
  });
  await flush();
  expect(view.container.querySelector(".opacity-value")?.textContent).toBe("60%");
  expect(view.container.querySelector<HTMLElement>(".opacity-preview__ghost")?.style.opacity).toBe("0.6");
  const smartCall = view.calls.filter((c) => c.cmd === "management" && c.args.action === "setOpacity").at(-1);
  expect(smartCall?.args.opacity).toEqual({ mode: "smart", value: 1, smartIdle: 0.6 });

  const normalButton = [...view.container.querySelectorAll<HTMLButtonElement>(".manage__mode")].find(
    (b) => b.textContent === "Normal",
  );
  await act(async () => normalButton?.click());
  expect(view.container.querySelector<HTMLElement>(".widget-shell")?.dataset.opacityMode).toBe("normal");
  const normalCall = view.calls.filter((c) => c.cmd === "management" && c.args.action === "setOpacity").at(-1);
  expect(normalCall?.args.opacity).toEqual({ mode: "normal", value: 1, smartIdle: 0.6 });
});

test("smart opacity restores 100% on hover/pointer/focus and fades to smartIdle after the 350ms delay", async () => {
  const view = await renderSurface({ mode: "smart", value: 1, smartIdle: 0.55 });
  const shell = () => view.container.querySelector<HTMLElement>(".widget-shell");
  const root = view.container.querySelector<HTMLElement>(".widget-root");
  expect(shell()?.dataset.opacityMode).toBe("smart");
  // Not interacting yet: stays 100% during the short delay, then rests at smartIdle.
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await flush(400);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("0.55");

  // Hover restores 100% immediately; leaving waits ~350ms before resting again.
  await act(async () => root?.dispatchEvent(new Event("pointerenter")));
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await act(async () => root?.dispatchEvent(new Event("pointerleave")));
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await flush(120);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await flush(300);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("0.55");

  // Pointer down holds 100% until release.
  await act(async () => root?.dispatchEvent(new Event("pointerdown", { bubbles: true })));
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await flush(420);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await act(async () => window.dispatchEvent(new Event("pointerup")));
  await flush(400);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("0.55");

  // Keyboard focus (after Tab modality) keeps 100% while focused; blur returns to resting after the delay.
  const menu = view.container.querySelector<HTMLButtonElement>('button[aria-label="Gerir widget"]');
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
  await act(async () => menu?.focus());
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await flush(400);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("1");
  await act(async () => menu?.blur());
  await flush(400);
  expect(shell()?.style.getPropertyValue("--widget-opacity")).toBe("0.55");
});
