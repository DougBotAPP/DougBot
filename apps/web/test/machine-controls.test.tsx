import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Machine, TabLinkStatus } from "@dougbot/client";
import { cleanup, within } from "@testing-library/react";
import { createFakeApi, fakeMachinesOf, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

describe("MachineControlsCard on a paired Windows PC settings page", () => {
  const renderMachine = async (machine: Partial<Machine> & { name: string }, tabLink?: TabLinkStatus) => {
    cleanup();
    const state = seedState();
    const api = createFakeApi(state);
    if (tabLink) {
      api.machines.tabLinkStatus = async () => tabLink;
    }
    const paired = fakeMachinesOf.get(api)?.pair({
      os: "windows",
      kind: "connected",
      access: { folders: [], tools: { claude: true, codex: false, commands: true, browser: true, desktop: false } },
      desktopUse: { available: false, reason: "Desktop use runs on Linux computers only", code: "desktop_use_linux" },
      ...machine,
    }) as Machine;
    await renderApp(`/org/${ORG_ID}/settings/computers/${paired.id}`, { api });
    await settle(8);
    return screen().getByRole("region", { name: "O que os agentes podem controlar aqui" });
  };

  test("distinguishes server-disabled PERSON_APPS_ENABLED, Windows desktopUse limit, and disconnected Chrome panel", async () => {
    const card = await renderMachine(
      {
        name: "Notebook Windows",
        apps: { available: true, reason: null, code: null, serverEnabled: false },
      },
      { connected: false, allowed: false, mode: null },
    );

    // Explains agents remain on main computer and target this PC on demand.
    expect(card.textContent).toContain("Os agentes continuam no computador principal e atuam em Notebook Windows");

    const appsRow = card.querySelector('[data-capability="apps"]') as HTMLElement;
    expect(appsRow.textContent).toContain("Desligado no servidor");
    expect(appsRow.textContent).toContain("PERSON_APPS_ENABLED=true");

    const desktopRow = card.querySelector('[data-capability="desktopUse"]') as HTMLElement;
    expect(desktopRow.textContent).toContain("Indisponível");
    expect(desktopRow.textContent).toContain("Indisponível no Windows");
    expect(desktopRow.textContent).toContain("limite da plataforma");

    const browserRow = card.querySelector('[data-capability="personalBrowser"]') as HTMLElement;
    expect(browserRow.textContent).toContain("Painel desconectado");
    expect(browserRow.textContent).toContain("Abra o painel lateral do DougBot");
  });

  test("shows ready local apps and connected Chrome extension panel when both are enabled", async () => {
    const card = await renderMachine(
      {
        name: "Notebook Windows",
        apps: { available: true, reason: null, code: null, serverEnabled: true },
      },
      { connected: true, allowed: true, mode: "approve" },
    );

    const appsRow = card.querySelector('[data-capability="apps"]') as HTMLElement;
    expect(within(appsRow).getByText("Pronto")).toBeTruthy();

    const browserRow = card.querySelector('[data-capability="personalBrowser"]') as HTMLElement;
    expect(browserRow.textContent).toContain("Painel conectado");
    expect(browserRow.textContent).toContain("priorizam sua aba aberta do Chrome");
  });
});
