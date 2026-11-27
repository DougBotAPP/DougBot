import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { ADA_ID, createFakeApi, meWithRole, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/*
 * The lab's header picker (a DM in the lab's shape): the pill says "<AI>/<model>", one click opens the AIs as a strip
 * of logos and the shown one's models in groups, the search filters them, a pick saves at once (Desfazer in the
 * toast), and whoever can't change the agent reads the pill with nothing to press.
 */

afterEach(() => cleanup());

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(6);
};

function labState() {
  const state = seedState();
  withChatPrefs(state, { advanced: false });
  return state;
}

async function openLab(state = labState()) {
  const api = createFakeApi(state);
  await renderApp(`/org/${ORG_ID}/dm/agent/${ADA_ID}`, { api });
  await settle(8);
  const header = document.querySelector(".lab-head") as HTMLElement;
  return { state, header };
}

async function openPicker() {
  const { state, header } = await openLab();
  const trigger = within(header).getByRole("button", { name: /^Mudar o modelo de Ada/ });
  await click(trigger);
  return { state, trigger, panel: document.querySelector(".mpl") as HTMLElement };
}

test("the lab's header pill opens the AIs as a strip and the shown one's models", async () => {
  const { trigger, panel } = await openPicker();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(panel).toBeTruthy();
  const tabs = within(panel).getAllByRole("tab");
  expect(tabs.map((b) => b.getAttribute("title"))).toContain("Claude");
  // One AI shown at a time, the rest reachable by the keys.
  expect(tabs.filter((b) => b.getAttribute("aria-selected") === "true")).toHaveLength(1);
  expect(within(panel).getByRole("button", { name: "Conectar uma IA" })).toBeTruthy();
  expect(within(panel).getByRole("listbox")).toBeTruthy();
  expect(within(panel).getByRole("textbox", { name: "Buscar modelos" })).toBeTruthy();
});

test("Claude's models in its account's group; the search filters; a pick saves the agent's model", async () => {
  const { state, panel } = await openPicker();
  await click(within(panel).getByRole("tab", { name: "Claude" }));
  expect(state.calls.some((c) => c.method === "agents.setBrain")).toBe(false);
  const names = [...panel.querySelectorAll(".mpl__model-name")].map((n) => n.textContent);
  expect(names).toEqual(["Automático", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
  expect(panel.querySelectorAll(".mpl__group-name").length).toBeGreaterThan(0);
  const search = within(panel).getByRole("textbox", { name: "Buscar modelos" });
  await act(async () => fireEvent.change(search, { target: { value: "son" } }));
  await settle(2);
  expect([...panel.querySelectorAll(".mpl__model-name")].map((n) => n.textContent)).toEqual(["Sonnet 5.5"]);
  await act(async () => fireEvent.change(search, { target: { value: "" } }));
  await settle(2);
  await click(within(panel).getByRole("option", { name: /Opus/ }));
  const call = state.calls.find((c) => c.method === "agents.setBrain");
  expect(call?.args[2]).toMatchObject({ brain: "claude_code", model: "opus" });
  expect(document.querySelector(".mpl")).toBeNull();
  expect(screen().getByRole("button", { name: "Desfazer" })).toBeTruthy();
});

test("the arrow keys move along the strip and show that AI's models", async () => {
  const { panel } = await openPicker();
  const tabs = within(panel).getAllByRole("tab");
  if (tabs.length < 2) return;
  const first = tabs.find((b) => b.getAttribute("aria-selected") === "true") as HTMLElement;
  first.focus();
  await act(async () => fireEvent.keyDown(first, { key: "ArrowDown" }));
  await settle(2);
  const now = within(panel)
    .getAllByRole("tab")
    .find((b) => b.getAttribute("aria-selected") === "true");
  expect(now).not.toBe(first);
  expect(document.activeElement).toBe(now as HTMLElement);
});

test("who can't change the agent reads the pill, with nothing to press", async () => {
  const state = labState();
  const ada = state.agents.find((a) => a.id === ADA_ID);
  if (ada) ada.ownerUserId = "someone_else";
  meWithRole(state, []);
  const { header } = await openLab(state);
  expect(within(header).queryByRole("button", { name: /^Mudar o modelo de Ada/ })).toBeNull();
  const pill = header.querySelector(".mpl-trigger[data-readonly]");
  expect(pill?.textContent).toBeTruthy();
  expect(pill?.getAttribute("title")).toContain("Só admins");
});
