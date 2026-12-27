import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const show = async (api: ReturnType<typeof createFakeApi>) => {
  await renderApp(`/org/${ORG_ID}/home`, { api });
  await settle(8);
};
const click = async (el: HTMLElement) => {
  await act(async () => {
    fireEvent.click(el);
  });
  await settle(2);
};
const columns = () =>
  [...document.querySelectorAll(".shell > :is(.lab-side,.shell__work,.lab-rail)")].map((el) => el.classList[0]);
const start = async () => {
  const more = screen().getByRole("button", { name: "Mais" });
  await act(async () => {
    fireEvent.keyDown(more, { key: "Enter" });
    fireEvent.keyUp(more, { key: "Enter" });
  });
  await settle(2);
  await click(screen().getByRole("menuitem", { name: "Modo custom" }));
  const notice = screen().getByRole("dialog", { name: "Modo custom" });
  expect(notice.textContent).toContain("sua conta");
  await click(within(notice).getByRole("button", { name: "Continuar" }));
  return within(screen().getByRole("region", { name: "Modo custom" }));
};
const drag = async (selector: string, x: number, y: number, abort = false) => {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(selector);
  el.setPointerCapture = () => {};
  await act(async () => {
    fireEvent.pointerDown(el, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: x, clientY: y });
    if (abort) fireEvent.keyDown(el, { key: "Escape" });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: x, clientY: y });
  });
};
const select = async (group: string, value: string) => {
  const options = screen().getByRole("radiogroup", { name: group });
  await click(within(options).getByRole("radio", { name: value }));
};

test("custom layout previews, cancels and saves, survives a new session and resets only the layout", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  await show(api);
  const page = document.querySelector(".shell__pages");
  let panel = await start();
  await select("Conversas", "Direita");
  const slider = panel.getByRole("slider", { name: "Redimensionar barra lateral" });
  await act(async () => {
    fireEvent.change(slider, { target: { value: "365" } });
  });
  expect(document.querySelector(".shell")?.getAttribute("style")).toContain("365px");
  expect(columns()).toEqual(["shell__work", "sidebar", "lab-rail"]);
  await click(panel.getByRole("button", { name: "Cancelar" }));
  expect(columns()).toEqual(["sidebar", "shell__work", "lab-rail"]);
  expect(state.sidebarView).toBeUndefined();
  expect(document.querySelector(".shell")?.getAttribute("style")).toContain("300px");

  panel = await start();
  await drag(".lab-side .layout-grip", window.innerWidth - 10, 20, true);
  expect(columns()).toEqual(["sidebar", "shell__work", "lab-rail"]);
  await drag(".lab-side .layout-grip", window.innerWidth - 10, 20);
  await drag(".lab-rail .layout-grip", 30, 20);
  expect(columns()).toEqual(["lab-rail", "shell__work", "sidebar"]);
  expect(document.querySelector(".shell__pages")).toBe(page);
  await select("Tamanho dos avatares", "Grande");
  await select("Drive", "Sempre");
  await select("Marketplace", "Em Mais");
  const icons = [...document.querySelectorAll<HTMLElement>("[data-layout-icon]")];
  icons.forEach((el, i) => {
    el.getBoundingClientRect = () => ({ top: i * 40, height: 32 }) as DOMRect;
  });
  await drag('[data-layout-icon="drive"]', 10, -60);
  expect(document.querySelectorAll("[data-layout-icon]")[1]?.getAttribute("data-layout-icon")).toBe("drive");
  const edge = screen().getByRole("separator", { name: "Redimensionar barra lateral" });
  await act(async () => {
    fireEvent.keyDown(edge, { key: "ArrowLeft" });
  });
  expect(edge.getAttribute("aria-valuenow")).toBe("316");
  expect(state.sidebarView).toBeUndefined();
  await click(panel.getByRole("button", { name: "Salvar" }));
  expect(state.sidebarView).toMatchObject({ chatWidth: 316, avatarSize: "large", chatSide: "right", railSide: "left" });
  expect(state.sidebarView?.rail).not.toContain("marketplace");
  expect(state.sidebarView?.rail).toContain("whatsapp");
  expect(document.querySelector(".layout-editor")).toBeNull();
  cleanup();
  await show(createFakeApi(state));
  expect(columns()).toEqual(["lab-rail", "shell__work", "sidebar"]);
  expect(document.querySelector(".lab-side")?.getAttribute("data-avatars")).toBe("large");
  expect(document.querySelector(".shell")?.getAttribute("style")).toContain("316px");
  expect([...document.querySelectorAll(".lab-rail a")].slice(0, 3).map((a) => a.getAttribute("aria-label"))).toEqual([
    "Início",
    "Drive",
    "Tarefas",
  ]);
  panel = await start();
  await click(panel.getByRole("button", { name: "Reset Interface" }));
  expect(columns()).toEqual(["sidebar", "shell__work", "lab-rail"]);
  expect(state.sidebarView?.chatSide).toBe("right");
  await click(panel.getByRole("button", { name: "Salvar" }));
  expect(state.sidebarView).toMatchObject({
    chatWidth: 300,
    avatarSize: "medium",
    chatSide: "left",
    railSide: "right",
    rail: null,
  });
}, 20000);

test("switching workspaces discards the preview without remounting the sidebar", async () => {
  const beta = "00000000-0000-4000-8000-0000000000b2";
  const state = seedState();
  state.me?.organizations.push({ id: beta, name: "Beta", role: "owner", chatPrefs: {} });
  const { router } = await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(state) });
  await settle(8);
  const side = document.querySelector(".lab-side");
  await start();
  await select("Conversas", "Direita");
  expect(columns()).toEqual(["shell__work", "sidebar", "lab-rail"]);
  for (const orgId of [beta, ORG_ID]) {
    await act(() => router.navigate({ to: "/org/$orgId/home", params: { orgId } }));
    await settle(8);
    expect(document.querySelector(".lab-side")).toBe(side);
    expect(document.querySelector(".layout-editor")).toBeNull();
    expect(columns()).toEqual(["sidebar", "shell__work", "lab-rail"]);
  }
  expect(state.sidebarView).toBeUndefined();
});

test("a failed save leaves the draft visible for a retry", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  const patch = api.orgs.patchSidebarLayout;
  api.orgs.patchSidebarLayout = async () => {
    throw new Error("offline");
  };
  await show(api);
  const panel = await start();
  await select("Páginas", "Esquerda");
  await select("Formato", "Ícones com nomes");
  await click(panel.getByRole("button", { name: "Salvar" }));
  expect(panel.getByRole("alert").textContent).toContain("Tente novamente");
  expect(state.sidebarView).toBeUndefined();
  expect(columns()).toEqual(["lab-rail", "sidebar", "shell__work"]);
  api.orgs.patchSidebarLayout = patch;
  await click(panel.getByRole("button", { name: "Salvar" }));
  expect(state.sidebarView).toMatchObject({ railLook: "names", railSide: "left" });
}, 15000);
