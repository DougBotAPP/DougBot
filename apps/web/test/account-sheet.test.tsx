import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { COMPACT_QUERY, PHONE_QUERY } from "@/components/NavDrawer";
import { pinFileClock } from "./clock";
import { createFakeApi, fakeMachinesOf, ORG_ID, seedState, withChatPrefs } from "./fake-api";
import { renderApp, screen, settle } from "./render";

pinFileClock();

let media: ReturnType<typeof spyOn> | null = null;
/** A phone: the narrow queries match. */
const phone = () => {
  media = spyOn(window, "matchMedia").mockImplementation(
    (q: string) =>
      ({
        matches: q === COMPACT_QUERY || q === PHONE_QUERY || q.includes("max-width"),
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
};

afterEach(() => {
  cleanup();
  media?.mockRestore();
  media = null;
  localStorage.clear();
});

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};

describe("the phone's account sheet (phone.html's conta)", () => {
  test("the compact plan reading excludes other model groups and old percentages after reset", async () => {
    phone();
    const api = createFakeApi(withChatPrefs(seedState()));
    fakeMachinesOf.get(api)?.setAiAccounts({
      computers: [],
      accounts: [
        {
          id: "own",
          kind: "codex",
          label: "Codex",
          status: "active",
          email: null,
          plan: null,
          ownerId: "me",
          ownerName: "Me",
          mine: true,
          provider: null,
          keyHint: null,
          machineId: "mac",
          computer: "Mac",
          usedBy: [],
          usage: {
            source: "probe",
            at: new Date(Date.now() - 120_000).toISOString(),
            windows: [
              { kind: "seven_day", usedPercent: 50, resetsAt: new Date(Date.now() - 60_000).toISOString() },
              { kind: "other", label: "Claude and GPT · 7d", usedPercent: 50 },
            ],
          },
        },
      ],
    });
    await renderApp(`/org/${ORG_ID}/home`, { api });
    await settle(8);
    await click(screen().getByRole("button", { name: "Sua conta e o workspace" }));
    const sheet = screen().getByRole("dialog", { name: "Sua conta e o workspace" });
    expect(within(sheet).getByText("0%")).toBeTruthy();
    expect(sheet.textContent).not.toContain("50%");
  });

  test("the face in the top bar opens it: me, my role and the workspace, my settings and the workspace's, Sair", async () => {
    phone();
    // Simple mode (Modo Dev off): Desenvolvedor is an entry only with the choice on, or on a server with no choice.
    const { router } = await renderApp(`/org/${ORG_ID}/home`, { api: createFakeApi(withChatPrefs(seedState())) });
    await settle(8);
    const face = screen().getByRole("button", { name: "Sua conta e o workspace" });
    expect(face.getAttribute("aria-haspopup")).toBe("dialog");
    // Not the sidebar: the drawer stays shut.
    await click(face);
    expect(document.getElementById("app-nav")?.getAttribute("data-open")).not.toBe("true");
    const sheet = screen().getByRole("dialog", { name: "Sua conta e o workspace" });
    const simple = within(sheet).getByRole("switch", { name: "Interface simples" });
    await click(simple);
    expect(document.documentElement.hasAttribute("data-simple-mode")).toBe(true);
    expect(simple.getAttribute("aria-checked")).toBe("true");
    expect(sheet.textContent).toContain("Walter");
    expect(sheet.textContent).toContain("Dono · Acme");
    expect(within(sheet).getByRole("button", { name: "Trocar" })).toBeTruthy();
    expect([...sheet.querySelectorAll(".vd-acct__label")].map((l) => l.textContent)).toEqual([
      "Sua conta",
      "Notificações",
      "Empresa",
      "Pessoas e agentes",
      "Apps conectados",
      "IA e plano",
    ]);
    expect(within(sheet).getByRole("button", { name: "Sair" })).toBeTruthy();
    // The mock's counts beside the workspace's rows: who is in it, the apps connected.
    const count = (row: RegExp) =>
      within(sheet).getByRole("button", { name: row }).querySelector(".vd-acct__count")?.textContent ?? null;
    expect(count(/Pessoas e agentes/)).toMatch(/^\d+$/);
    expect(count(/Apps conectados/)).toMatch(/^\d+$/);
    // Apps conectados counts what its page lists: the catalog's connections and the servers connected by address.
    const state = seedState();
    const active = state.connections.filter((c) => !c.revokedAt).length;
    expect(count(/Apps conectados/)).toBe(String(active));
    // A row opens its page in Ajustes, and the sheet closes.
    await click(within(sheet).getByRole("button", { name: /Pessoas e agentes/ }));
    expect(router.state.location.pathname).toBe(`/org/${ORG_ID}/settings/members`);
    expect(screen().queryByRole("dialog", { name: "Sua conta e o workspace" })).toBeNull();
  });
});

test("Apps conectados counts a server connected by its address too, as its page and an agent's Pode usar do", async () => {
  phone();
  const state = seedState();
  const api = createFakeApi(state);
  await api.customConnectors.connect(ORG_ID, {
    serverUrl: "https://mcp.canva.com/mcp",
    apiKey: "k-1234567890",
    returnTo: "/settings/connectors",
  });
  await renderApp(`/org/${ORG_ID}/home`, { api });
  await settle(8);
  await click(screen().getByRole("button", { name: "Sua conta e o workspace" }));
  const sheet = screen().getByRole("dialog", { name: "Sua conta e o workspace" });
  const apps = within(sheet)
    .getByRole("button", { name: /Apps conectados/ })
    .querySelector(".vd-acct__count");
  expect(apps?.textContent).toBe(String(state.connections.filter((c) => !c.revokedAt).length + 1));
});
