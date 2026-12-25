import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { ServerUpdate } from "@dougbot/client";
import { keys } from "@dougbot/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { resetOutdatedHidden } from "@/components/ServerOutdated";
import { resetServerUpdateFlow, updaterCommand } from "@/components/ServerUpdate";
import { createFakeApi, ENG_ID, ORG_ID, seedLegacyState, type seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// The sidebar's foot (docs/adr/doug-0063-update-from-the-app.md): Uso for everyone, and the installation owner's update
// while a newer DougBot is published.

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetServerUpdateFlow();
  resetOutdatedHidden();
});

const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const available = (over: Partial<ServerUpdate> = {}): ServerUpdate => ({
  current: OLD,
  latest: NEW,
  available: true,
  behind: 2,
  changes: ["Celular: Editar antes abre uma tela do app", "Rodapé com Uso e Atualizar"],
  updater: true,
  state: "idle",
  since: null,
  ...over,
});

type State = ReturnType<typeof seedState>;
let path = () => "";
const go = async (state: State) => {
  const rendered = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(state) });
  path = () => rendered.router.state.location.pathname;
  await settle(8);
  return { state, ...rendered };
};
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(3);
};
const nav = () => document.getElementById("app-nav") as HTMLElement;
const foot = () => nav().querySelector(".sidebar__footbar") as HTMLElement;

test("Uso is at the foot for every member; the update only when the owner has one", async () => {
  await go(seedLegacyState());
  const uso = within(foot()).getByRole("button", { name: "IA e uso" });
  expect(within(foot()).queryByRole("button", { name: "Atualizar o DougBot" })).toBeNull();
  await click(uso);
  expect(path()).toBe(`/org/${ORG_ID}/settings/usage`);
});

test("a newer DougBot: the dialog says from where to where and what changed, and asks the updater", async () => {
  const { state, services } = await go(seedLegacyState({ serverUpdate: available() }));
  await click(within(foot()).getByRole("button", { name: "Atualizar o DougBot" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar o DougBot" });
  expect(dialog.textContent).toContain("Da versão 1111111 para a 2222222");
  expect([...dialog.querySelectorAll(".server-update__changes li")].map((li) => li.textContent)).toEqual([
    "Celular: Editar antes abre uma tela do app",
    "Rodapé com Uso e Atualizar",
  ]);
  expect(dialog.querySelector(".machine-command")).toBeNull();
  await click(within(dialog).getByRole("button", { name: "Atualizar agora" }));
  expect(state.calls.some((c) => c.method === "system.requestServerUpdate")).toBe(true);
  expect(dialog.textContent).toContain("Pedido. O servidor começa em até um minuto.");
  expect(within(dialog).getByRole("button", { name: "Atualizar agora" }).hasAttribute("disabled")).toBe(true);

  // When the updated server comes back with state "done", the dialog stays open with success feedback and Reload.
  state.serverUpdate = available({
    current: NEW,
    latest: NEW,
    available: false,
    behind: 0,
    changes: [],
    state: "done",
    since: new Date().toISOString(),
  });
  await act(async () => {
    await services.queryClient.refetchQueries({ queryKey: keys.serverUpdate });
  });
  await settle(5);
  expect(dialog.textContent).toContain("DougBot atualizado.");
  expect(within(dialog).getByRole("button", { name: "Recarregar" })).toBeTruthy();
});

test("no updater on the machine: the command comes from the server address, never private GitHub, and no button to press", async () => {
  await go(seedLegacyState({ serverUpdate: available({ updater: false, current: null }) }));
  await click(within(foot()).getByRole("button", { name: "Atualizar o DougBot" }));
  const dialog = screen().getByRole("dialog", { name: "Atualizar o DougBot" });
  expect(dialog.textContent).toContain("Versão nova: 2222222");
  const code = dialog.querySelector(".machine-command code")?.textContent ?? "";
  expect(code).toBe(
    "sudo curl -fsSL https://app.agentes.chat/install/doug-update.sh -o doug-update.sh && sudo sh doug-update.sh install",
  );
  expect(code).not.toContain("raw.githubusercontent.com");
  expect(code).not.toContain("github.com/DougBotAPP");
  expect(within(dialog).getByRole("button", { name: "Atualizar agora" }).hasAttribute("disabled")).toBe(true);

  cleanup();
  await go(
    seedLegacyState({
      serverUpdate: available({ updater: false, current: null }),
      instance: { url: "https://meu.servidor.example" },
    }),
  );
  await click(within(foot()).getByRole("button", { name: "Atualizar o DougBot" }));
  const customCode = screen()
    .getByRole("dialog", { name: "Atualizar o DougBot" })
    .querySelector(".machine-command code")?.textContent;
  expect(customCode).toBe(
    "sudo curl -fsSL https://meu.servidor.example/install/doug-update.sh -o doug-update.sh && sudo sh doug-update.sh install",
  );
});

test("updaterCommand normalizes the server origin and falls back cleanly", () => {
  expect(updaterCommand("https://srv.example.com/app/path")).toBe(
    "sudo curl -fsSL https://srv.example.com/install/doug-update.sh -o doug-update.sh && sudo sh doug-update.sh install",
  );
  expect(updaterCommand(null)).toBe(
    "sudo curl -fsSL https://dougbot.app/install/doug-update.sh -o doug-update.sh && sudo sh doug-update.sh install",
  );
  expect(updaterCommand("javascript:alert(1)")).toBe(
    "sudo curl -fsSL https://dougbot.app/install/doug-update.sh -o doug-update.sh && sudo sh doug-update.sh install",
  );
});
