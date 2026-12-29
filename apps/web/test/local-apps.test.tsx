import { afterEach, describe, expect, test } from "bun:test";
import { localAppKeys } from "@dougbot/client";
import { domWindow, setupDom } from "@dougbot/ui/testing/dom";
import { exhaust, product } from "@dougbot/ui/testing/property";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { csvEscape } from "@/components/local-apps/AppDataInspector";
import { localAppsWords } from "@/components/local-apps/words";
import { loadI18n } from "@/i18n";
import { ATLAS_ID, createFakeApi, ENG_ID, fakeLocalAppsOf, ORG_ID, seedState } from "./fake-api";
import { createI18n } from "./i18n";
import { renderApp, screen, settle } from "./render";

const originalCreateObjectUrl = URL.createObjectURL;
const nativeObserver = globalThis.IntersectionObserver;
let originalWindowOpen: ReturnType<typeof domWindow>["open"] | undefined;

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  URL.createObjectURL = originalCreateObjectUrl;
  globalThis.IntersectionObserver = nativeObserver;
  const win = domWindow();
  if (originalWindowOpen) win.open = originalWindowOpen;
  delete (win as unknown as { __dougbotLocalApp?: unknown }).__dougbotLocalApp;
  delete (win as unknown as { __agentesDesktop?: unknown }).__agentesDesktop;
});

const strings = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "function"
      ? [String(value("X", 2))]
      : value && typeof value === "object"
        ? Object.values(value).flatMap(strings)
        : [];

const click = async (el: Element) => {
  fireEvent.click(el);
  await settle(6);
};

const seedLocalAppsState = () => seedState({ authConfig: { localApps: true } });

const pickMenu = async (scope: HTMLElement, triggerName: string | RegExp, itemName: string | RegExp) => {
  const trigger = within(scope).getByRole("button", { name: triggerName });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.keyUp(trigger, { key: "Enter" });
  await settle(4);
  const item = within(screen().getByRole("menu")).getByRole("menuitem", { name: itemName });
  await click(item);
};

describe("mini-apps words & brand", () => {
  test("sidebar labels and templates are complete with only the startup language", async () => {
    const full = createI18n();
    for (const lang of ["pt-BR", "en", "de"] as const) {
      const first = await loadI18n(lang);
      const words = localAppsWords(first, lang);
      expect(words.saveAsApp).toBe(localAppsWords(full, lang).saveAsApp);
      expect(words.meta.count(12)).toContain("12");
      expect(words.removed("ABC")).toContain("ABC");
      expect(words.versions.revision(17)).toContain("17");
      expect(words.connectors.label(3)).toContain("3");
      expect(first.hasResourceBundle(lang === "de" ? "en" : "de", "translation")).toBe(false);
    }
  });

  test("provides pt-BR and en copy with DougBot brand and no semicolons", () => {
    const instance = createI18n();
    expect(localAppsWords(instance, "pt-BR").saveAsApp).toBe("Salvar como app");
    expect(localAppsWords(instance, "en").saveAsApp).toBe("Save as app");
    expect(localAppsWords(instance, "de").saveAsApp).toBe("Als App speichern");
    expect(localAppsWords(instance, "xx").saveAsApp).toBe("Save as app");

    for (const lang of ["pt-BR", "en"]) {
      for (const text of strings(localAppsWords(instance, lang))) {
        expect(text).not.toContain(";");
        expect(text.toLowerCase()).not.toContain("agentes.chat");
      }
    }
  });
});

test("collection invalidation includes draft and live inspector caches", () => {
  const prefix = localAppKeys.collections(ORG_ID, "app");
  for (const env of ["draft", "live"] as const)
    expect(localAppKeys.collections(ORG_ID, "app", env)).toEqual([...prefix, env]);
});

test("inspector CSV exports formula-like strings as text and preserves negative numbers", () => {
  expect(csvEscape(" =SUM(1,2)")).toBe(`"' =SUM(1,2)"`);
  expect(csvEscape(-20)).toBe("-20");
});

describe("default-off feature flag", () => {
  test("hides Save as app, Ferramentas tile, and renders disabled states without API calls when off", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const block = await api.artifacts.create(ORG_ID, {
      title: "Bloco HTML",
      channelId: ENG_ID,
      content: { kind: "block", subtitle: "HTML ao vivo", html: "<button>Ok</button>" },
    });
    state.messages.push({
      id: "m-live-off",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Aqui:",
      mentionedAgentIds: [],
      agentRunId: "r-live-off",
      meta: { artifacts: [{ id: block.id, version: 1 }] },
      createdAt: new Date().toISOString(),
    });

    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(10);
    expect(screen().queryByRole("button", { name: "Salvar como app" })).toBeNull();
    cleanup();

    await renderApp(`/org/${ORG_ID}/tools`, { api });
    await settle(10);
    expect(screen().queryByText("Mini-apps")).toBeNull();
    cleanup();

    await renderApp(`/org/${ORG_ID}/apps`, { api });
    await settle(10);
    expect(screen().getByText("Mini-apps desativados")).toBeTruthy();
    expect(state.calls.some((c) => c.method.startsWith("localApps."))).toBe(false);
    cleanup();

    await renderApp(`/local-app/${ORG_ID}/la_starter_ledger__`, { api });
    await settle(10);
    expect(screen().getByText("Mini-apps desativados")).toBeTruthy();
    expect(state.calls.some((c) => c.method.startsWith("localApps."))).toBe(false);
  });
});

describe("SaveAsApp on HTML pages and HTML Live Blocks", () => {
  test("saves an HTML Live Block as a Mini-App and navigates to its page", async () => {
    const state = seedLocalAppsState();
    const api = createFakeApi(state);
    const block = await api.artifacts.create(ORG_ID, {
      title: "Simulador de Margem",
      channelId: ENG_ID,
      content: { kind: "block", subtitle: "HTML ao vivo", html: "<button>Calcular</button>" },
    });
    state.messages.push({
      id: "m-live-html",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Aqui está o simulador:",
      mentionedAgentIds: [],
      agentRunId: "r-live-html",
      meta: { artifacts: [{ id: block.id, version: 1 }] },
      createdAt: new Date().toISOString(),
    });

    const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(10);

    const saveBtn = screen().getByRole("button", { name: "Salvar como app" });
    await click(saveBtn);
    await settle(6);

    const saveCalls = state.calls.filter((c) => c.method === "localApps.save");
    expect(saveCalls).toHaveLength(1);
    expect(router.state.location.pathname).toMatch(new RegExp(`^/org/${ORG_ID}/apps/la_`));
  });

  test("saves an HTML artifact from its viewer modal and closes the modal", async () => {
    const state = seedLocalAppsState();
    const api = createFakeApi(state);
    const list = await api.artifacts.list(ORG_ID);
    const htmlArt = list.find((a) => a.kind === "html")!;

    state.messages.push({
      id: "m-html-art",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Painel pronto.",
      mentionedAgentIds: [],
      agentRunId: "r-html-art",
      meta: { artifacts: [{ id: htmlArt.id, version: 1 }] },
      createdAt: new Date().toISOString(),
    });

    const { router } = await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(10);

    await click(screen().getByRole("button", { name: `Abrir ${htmlArt.title}` }));
    const dialog = screen().getByRole("dialog", { name: htmlArt.title });
    const saveBtn = within(dialog).getByRole("button", { name: "Salvar como app" });
    await click(saveBtn);
    await settle(6);

    expect(screen().queryByRole("dialog", { name: htmlArt.title })).toBeNull();
    expect(router.state.location.pathname).toMatch(new RegExp(`^/org/${ORG_ID}/apps/la_`));
  });
});

describe("LocalAppsPage catalog", () => {
  test("lists starters + saved apps, filters, searches, renames inline, opens window, and supports Undo on remove", async () => {
    const state = seedLocalAppsState();
    const api = createFakeApi(state);
    const htmlArt = (await api.artifacts.list(ORG_ID)).find((a) => a.kind === "html")!;
    const { app: saved } = await api.localApps.save(ORG_ID, { artifactId: htmlArt.id, name: "Radar Semanal" });

    const openedWindows: string[] = [];
    originalWindowOpen = domWindow().open;
    window.open = ((url: string) => {
      openedWindows.push(url);
      return null;
    }) as typeof window.open;

    await renderApp(`/org/${ORG_ID}/apps`, { api });
    await settle(10);

    expect(screen().getByRole("heading", { name: "Mini-apps" })).toBeTruthy();
    expect(screen().getByText("Radar Semanal")).toBeTruthy();
    expect(screen().getByText("Ledger")).toBeTruthy();
    expect(screen().getByText("Cohort Studio")).toBeTruthy();
    expect(screen().getByText("Fleet Telemetry")).toBeTruthy();
    expect(screen().getByText("BigTable")).toBeTruthy();

    // Filter to saved only.
    await click(screen().getByRole("radio", { name: "Salvos" }));
    expect(screen().getByText("Radar Semanal")).toBeTruthy();
    expect(screen().queryByText("Ledger")).toBeNull();

    // Filter to samples only.
    await click(screen().getByRole("radio", { name: "Exemplos" }));
    expect(screen().getByText("Ledger")).toBeTruthy();
    expect(screen().queryByText("Radar Semanal")).toBeNull();

    // All + search.
    await click(screen().getByRole("radio", { name: "Todos" }));
    fireEvent.change(screen().getByLabelText("Buscar mini-apps"), { target: { value: "Radar" } });
    await settle(4);
    expect(screen().getByText("Radar Semanal")).toBeTruthy();
    expect(screen().queryByText("Ledger")).toBeNull();

    // Open in window from saved card.
    const savedCard = screen().getByTestId(`local-app-card-${saved.id}`);
    await click(within(savedCard).getByRole("button", { name: "Abrir em janela" }));
    expect(openedWindows).toContain(`/local-app/${ORG_ID}/${saved.id}`);

    // Inline rename.
    await pickMenu(savedCard, "Mais ações", "Renomear");
    const renameInput = within(savedCard).getByLabelText("Renomear");
    fireEvent.change(renameInput, { target: { value: "Radar Executivo" } });
    fireEvent.submit(renameInput.closest("form")!);
    await settle(6);
    expect(screen().getByText("Radar Executivo")).toBeTruthy();

    // Clear search and test remove + undo on a starter app.
    fireEvent.change(screen().getByLabelText("Buscar mini-apps"), { target: { value: "" } });
    await settle(4);
    const ledgerCard = screen().getByTestId("local-app-card-la_starter_ledger__");
    await pickMenu(ledgerCard, "Mais ações", "Remover");
    await settle(6);
    expect(screen().queryByTestId("local-app-card-la_starter_ledger__")).toBeNull();

    // Click inline Undo button.
    const [undoBtn] = screen().getAllByRole("button", { name: "Desfazer" });
    await click(undoBtn!);
    await settle(8);
    expect(screen().getByTestId("local-app-card-la_starter_ledger__")).toBeTruthy();
  });
});

describe("LocalAppView runtime & Electron desktop bridge", () => {
  test("mounts sandboxed iframe, switches/pins versions, bridges postMessage RPC, and toggles Add to Desktop", async () => {
    const state = seedLocalAppsState();
    const api = createFakeApi(state);
    const htmlArt = (await api.artifacts.list(ORG_ID)).find((a) => a.kind === "html")!;
    const { app } = await api.localApps.save(ORG_ID, { artifactId: htmlArt.id, name: "CRM Mini" });

    // Seed v2 in fake store so version switching & pinning UI appears.
    const fake = fakeLocalAppsOf.get(api)!;
    const entry = fake.entries.get(app.id)!;
    entry.app.latestRev = 2;
    entry.app.activeRev = 2;
    entry.app.versions.unshift({ rev: 2, sourceVersion: 2, uses: ["state"], createdAt: entry.app.updatedAt });
    entry.versions[2] = {
      html: "<!doctype html><h1>v2</h1>",
      uses: ["state"],
      sourceVersion: 2,
      createdAt: entry.app.updatedAt,
    };

    const blobs: Blob[] = [];
    URL.createObjectURL = ((blob: Blob) => {
      blobs.push(blob);
      return `blob:la-${blobs.length}`;
    }) as typeof URL.createObjectURL;

    const installed = new Map<string, { desktopPath: string | null }>();
    const desktopCalls: string[] = [];
    (window as { __dougbotLocalApp?: unknown }).__dougbotLocalApp = {
      openChat: async (p: { orgId: string; channelId: string }) => {
        desktopCalls.push(`openChat:${p.orgId}:${p.channelId}`);
      },
      install: async (p: { orgId: string; appId: string; name: string }) => {
        desktopCalls.push(`install:${p.appId}`);
        const row = {
          orgId: p.orgId,
          appId: p.appId,
          name: p.name,
          launcherPath: `/tmp/${p.appId}.desktop`,
          iconPath: null,
          desktopPath: null,
          bundleId: "com.dougbot.test",
          installedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        installed.set(p.appId, { desktopPath: null });
        return row;
      },
      uninstall: async (p: { orgId: string; appId: string }) => {
        desktopCalls.push(`uninstall:${p.appId}`);
        installed.delete(p.appId);
        return { removed: true };
      },
      addToDesktop: async (p: { orgId: string; appId: string; name: string }) => {
        desktopCalls.push(`addToDesktop:${p.appId}`);
        const row = {
          orgId: p.orgId,
          appId: p.appId,
          name: p.name,
          launcherPath: `/tmp/${p.appId}.desktop`,
          iconPath: null,
          desktopPath: `/tmp/Desktop/${p.name}.desktop`,
          bundleId: "com.dougbot.test",
          installedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        installed.set(p.appId, { desktopPath: row.desktopPath });
        return row;
      },
      removeFromDesktop: async (p: { orgId: string; appId: string }) => {
        desktopCalls.push(`removeFromDesktop:${p.appId}`);
        installed.set(p.appId, { desktopPath: null });
        return {
          orgId: p.orgId,
          appId: p.appId,
          name: "CRM Mini",
          launcherPath: `/tmp/${p.appId}.desktop`,
          iconPath: null,
          desktopPath: null,
          bundleId: "com.dougbot.test",
          installedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
      listInstalled: async (p: { orgId: string }) => {
        return [...installed.entries()].map(([id, v]) => ({
          orgId: p.orgId,
          appId: id,
          name: "CRM Mini",
          launcherPath: `/tmp/${id}.desktop`,
          iconPath: null,
          desktopPath: v.desktopPath,
          bundleId: "com.dougbot.test",
          installedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }));
      },
    };

    await renderApp(`/local-app/${ORG_ID}/${app.id}`, { api });
    await settle(10);

    // Standalone window has no workspace sidebar.
    expect(document.getElementById("app-nav")).toBeNull();

    // Sandboxed iframe uses allow-scripts without allow-same-origin or srcdoc.
    const iframe = document.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.hasAttribute("srcdoc")).toBe(false);

    // Extract injected per-mount token from generated blob HTML and verify postMessage RPC bridge.
    const pageHtml = await blobs[blobs.length - 1]!.text();
    const tokenMatch = /"token":"([^"]+)"/.exec(pageHtml);
    expect(tokenMatch?.[1]).toBeTruthy();
    const token = tokenMatch![1]!;

    const postedToFrame: unknown[] = [];
    const mockFrameWin = {
      postMessage: (payload: unknown) => {
        postedToFrame.push(payload);
      },
    };
    Object.defineProperty(iframe, "contentWindow", { configurable: true, get: () => mockFrameWin });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: mockFrameWin as unknown as Window,
          data: { dougbotApp: 1, token, type: "ready" },
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          source: mockFrameWin as unknown as Window,
          data: {
            dougbotApp: 1,
            token,
            type: "rpc",
            id: "rpc_1",
            method: "dougbot/state/set",
            params: { key: "filter", value: "active" },
            engaged: true,
          },
        }),
      );
    });
    await settle(6);

    expect(postedToFrame).toContainEqual({
      dougbotAppHost: 1,
      token,
      type: "rpc:res",
      id: "rpc_1",
      ok: true,
      result: { key: "filter", saved: true },
    });

    const rpc = (id: string, method: string, params: Record<string, unknown>) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          source: mockFrameWin as unknown as Window,
          data: { dougbotApp: 1, token, type: "rpc", id, method, params, engaged: true },
        }),
      );
    act(() => {
      rpc("sum", "doug/db/aggregate", { collection: "sales", op: "sum", field: "price", env: "live" });
      rpc("watch", "doug/db/subscribe", { collection: "sales" });
      rpc("add", "doug/db/create", { collection: "sales", data: { price: 10 } });
      rpc("me", "doug/auth/me", {});
      rpc("download", "doug/download", { filename: "report.csv", content: "YQ==", encoding: "base64" });
    });
    await settle(6);
    expect(state.calls.find((c) => c.method === "localApps.previewDb")?.args).toMatchObject([
      ORG_ID,
      app.id,
      "aggregate",
      { collection: "sales", env: "draft", aggregate: { op: "sum", field: "price" } },
    ]);
    expect(postedToFrame).toContainEqual(
      expect.objectContaining({ type: "event", event: expect.objectContaining({ collection: "sales", env: "draft" }) }),
    );
    expect(postedToFrame).toContainEqual(
      expect.objectContaining({ id: "me", result: expect.objectContaining({ kind: "member", team: true }) }),
    );
    expect(postedToFrame).toContainEqual(
      expect.objectContaining({
        id: "download",
        ok: false,
        error: expect.objectContaining({ code: "engagement_required" }),
      }),
    );
    // Pin version.
    await click(screen().getByRole("button", { name: "Fixar nesta versão" }));
    expect(screen().getByRole("button", { name: "Seguir mais recente" })).toBeTruthy();

    // Add to Desktop -> toggles to Remove from Desktop.
    await click(screen().getByRole("button", { name: "Adicionar à Área de Trabalho" }));
    expect(desktopCalls).toContain(`addToDesktop:${app.id}`);
    expect(screen().getByRole("button", { name: "Remover da Área de Trabalho" })).toBeTruthy();
  });
});

describe("Hosted apps UI: inline preview card, building state, share dialog, inspector, authorize & worst cases", () => {
  test("renders AppPreviewCard inline in chat when ArtifactRef carries localAppId and opens Share dialog", async () => {
    const state = seedState({
      authConfig: { localApps: true, appsHosting: true, appsDomain: "example.net", appsHostPrefix: "app-" },
    });
    const api = createFakeApi(state);
    const htmlArt = (await api.artifacts.list(ORG_ID)).find((a) => a.kind === "html")!;
    const { app } = await api.localApps.save(ORG_ID, {
      artifactId: htmlArt.id,
      name: "Pipeline de Vendas Q4 com Nome Muito Longo para Quebrar Corretamente no Cartão",
      manifest: {
        version: 1,
        uses: ["state"],
        collections: [{ name: "leads", preset: "inbox", fields: { email: "string", note: "string" } }],
      },
    });

    URL.createObjectURL = (() => "blob:preview-1") as typeof URL.createObjectURL;
    globalThis.IntersectionObserver = class {
      constructor(readonly cb: IntersectionObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() => this.cb([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never));
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;

    state.messages.push({
      id: "m-app-preview",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "agent", id: ATLAS_ID },
      body: "Pronto, aqui está seu app interativo:",
      mentionedAgentIds: [],
      agentRunId: "r-app-preview",
      meta: { artifacts: [{ id: htmlArt.id, version: 1, title: app.name, localAppId: app.id }] },
      createdAt: new Date().toISOString(),
    });

    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(12);

    const card = screen().getByTestId(`app-preview-card-${app.id}`);
    expect(card).toBeTruthy();
    expect(within(card).getByText("Apps")).toBeTruthy();
    expect(within(card).getByText("Rascunho")).toBeTruthy();
    expect(card.querySelector("iframe")).not.toBeNull();

    // Open Publish / Share dialog from inline card.
    await click(within(card).getByRole("button", { name: "Publicar" }));
    await settle(8);
    const dialog = screen().getByRole("dialog");
    expect(within(dialog).getByText("Compartilhar com a equipe")).toBeTruthy();
    expect(within(dialog).getByText("Compartilhar com o mundo")).toBeTruthy();
    expect(within(dialog).getByText(/https:\/\/app-.*\.example\.net/)).toBeTruthy();

    // Open team AccessDialog inside Share dialog.
    await click(within(dialog).getByRole("button", { name: "Gerenciar acesso da equipe" }));
    await settle(6);
    expect(screen().getByRole("dialog", { name: "Acesso da equipe" })).toBeTruthy();
  });

  test("renders AppBuildingCard active state cleanly", async () => {
    const { AppBuildingCard } = await import("@/components/local-apps/AppPreviewCard");
    const { render } = await import("@testing-library/react");
    const { I18nextProvider } = await import("react-i18next");
    const { createI18n } = await import("./i18n");
    const i18n = createI18n("en");
    const { getByText } = render(
      <I18nextProvider i18n={i18n}>
        <AppBuildingCard name="Revenue Dashboard" step="write_app" />
      </I18nextProvider>,
    );
    expect(getByText("Building Revenue Dashboard...")).toBeTruthy();
    expect(getByText("Writing app code")).toBeTruthy();
  });

  test("LocalAppView opens AppDataInspector across Data, Users, Releases, and Diagnostics tabs with worst-case long data", async () => {
    const state = seedState({ authConfig: { localApps: true, appsHosting: true, appsDomain: "example.net" } });
    const api = createFakeApi(state);
    const htmlArt = (await api.artifacts.list(ORG_ID)).find((a) => a.kind === "html")!;
    const { app } = await api.localApps.save(ORG_ID, {
      artifactId: htmlArt.id,
      name: "Painel Corporativo de Indicadores Financeiros Internacionais 2026",
      manifest: {
        version: 1,
        uses: ["state"],
        collections: [{ name: "pedidos_clientes", preset: "shared", fields: { cliente: "string", total: "number" } }],
      },
    });
    const fake = fakeLocalAppsOf.get(api)!;
    const entry = fake.entries.get(app.id)!;
    entry.records["draft:pedidos_clientes"] = [
      {
        id: crypto.randomUUID(),
        data: {
          cliente: "super.long.enterprise.contact.address.for.geometry.testing@international-corp.example.com",
          total: 129500,
        },
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    entry.collections[0]!.recordsCount = 1;
    entry.collections[0]!.bytesUsed = 256;
    entry.errors.push({
      id: crypto.randomUUID(),
      appId: app.id,
      releaseN: 1,
      rev: 1,
      fingerprint: "abc",
      message: "TypeError: Cannot read properties of undefined (reading 'renderChart')",
      stack: null,
      occurrences: 4,
      firstSeenAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    });
    entry.users.push({
      id: crypto.randomUUID(),
      appId: app.id,
      kind: "external",
      memberUserId: null,
      email: "very.long.external.collaborator.email@partner-organization.example.org",
      name: "External Collaborator With Long Display Name",
      role: "user",
      blockedAt: null,
      lastSeenAt: null,
      createdAt: new Date().toISOString(),
    });
    entry.sessions.push({
      id: crypto.randomUUID(),
      appUserId: entry.users[0]!.id,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      createdAt: new Date().toISOString(),
    });

    // Publish two releases so Releases tab shows rollback button.
    const { report } = await api.localApps.scan(ORG_ID, app.id, { rev: 1 });
    await api.localApps.publish(ORG_ID, app.id, {
      rev: 1,
      htmlSha256: report.htmlSha256,
      slug: "painel-corporativo-indicadores-2026",
      visibility: "public",
      acknowledgeWarnings: true,
    });
    await api.localApps.publish(ORG_ID, app.id, {
      rev: 1,
      htmlSha256: report.htmlSha256,
      slug: "painel-corporativo-indicadores-2026",
      visibility: "public",
      acknowledgeWarnings: true,
    });

    await renderApp(`/org/${ORG_ID}/apps/${app.id}`, { api });
    await settle(10);

    // Center status pill + Share button visible.
    expect(screen().getByTestId("local-app-status-pill")).toBeTruthy();
    expect(screen().getByRole("button", { name: "Compartilhar" })).toBeTruthy();

    // Open inspector via overflow menu -> Database & Users.
    await pickMenu(document.body, "Mais ações", "Banco de dados e Usuários");
    await settle(8);
    expect(screen().getByText("Inspetor do App")).toBeTruthy();
    expect(screen().getByText("Exportar CSV")).toBeTruthy();
    expect(screen().getByText("Exportar JSON")).toBeTruthy();

    // Switch to Users & Invites tab, create an invite, and revoke session.
    await act(async () => {
      fireEvent.mouseDown(screen().getByRole("tab", { name: "Usuários e Convites" }), { button: 0 });
    });
    await settle(6);
    fireEvent.change(screen().getByLabelText("Convites"), { target: { value: "novo@parceiro.com" } });
    await click(screen().getByRole("button", { name: "Criar convite" }));
    await settle(6);
    expect(screen().getByText("novo@parceiro.com")).toBeTruthy();
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          copied = value;
        },
      },
    });
    try {
      await click(screen().getByRole("button", { name: "Copiar link do convite" }));
      expect(copied).toStartWith("https://painel-corporativo-indicadores-2026.example.net/#invite=tok_");
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
    await click(screen().getByRole("button", { name: "Revogar" }));
    await settle(6);

    // Switch to Releases tab and click Rollback on release #1.
    await act(async () => {
      fireEvent.mouseDown(screen().getByRole("tab", { name: "Publicações" }), { button: 0 });
    });
    await settle(6);
    await click(screen().getByRole("button", { name: "Reverter" }));
    await settle(6);
    expect(state.calls.some((c) => c.method === "localApps.rollback")).toBe(true);

    // Switch to Diagnostics tab and click Fix with agent.
    await act(async () => {
      fireEvent.mouseDown(screen().getByRole("tab", { name: "Diagnóstico e Vínculos" }), { button: 0 });
    });
    await settle(6);
    expect(screen().getByText(/renderChart/)).toBeTruthy();
    await click(screen().getByRole("button", { name: "Corrigir com agente" }));
    await settle(6);
    expect(state.calls.some((c) => c.method === "chat.post")).toBe(true);
  });

  test("renders /apps/authorize teammate PKCE confirmation screen and rejects invalid returnUrl", async () => {
    const state = seedState({ authConfig: { localApps: true, appsHosting: true, appsDomain: "example.net" } });
    const api = createFakeApi(state);

    await renderApp("/apps/authorize?slug=sales-app&name=Sales%20App&state=s123&challenge=c456", { api });
    await settle(8);
    expect(screen().getByRole("heading", { name: "Entrar em Sales App" })).toBeTruthy();
    expect(screen().getByRole("button", { name: "Continuar para o app" })).toBeTruthy();
    cleanup();

    await renderApp(
      "/apps/authorize?slug=sales-app&name=Sales%20App&state=s123&code_challenge=c456&returnUrl=https%3A%2F%2Fsales-app.example.net%2F_doug%2Fauth%2Fcallback",
      { api },
    );
    await settle(8);
    expect(screen().getByRole("heading", { name: "Entrar em Sales App" })).toBeTruthy();
    cleanup();

    await renderApp(
      "/apps/authorize?slug=sales-app&state=s123&code_challenge=c456&returnUrl=https%3A%2F%2Fevil.example.com%2F_doug%2Fauth%2Fcallback",
      { api },
    );
    await settle(8);
    expect(screen().getByText("Este link de acesso está incompleto ou expirou.")).toBeTruthy();
    cleanup();
    await renderApp(
      "/apps/authorize?slug=sales-app&state=s123&challenge=c456&returnUrl=https%3A%2F%2Fother.example.net%2F_doug%2Fauth%2Fcallback",
      { api },
    );
    await settle(8);
    expect(screen().getByText("Este link de acesso está incompleto ou expirou.")).toBeTruthy();
    cleanup();

    const prefixedState = seedState({
      authConfig: { localApps: true, appsHosting: true, appsDomain: "example.net", appsHostPrefix: "app-" },
    });
    const prefixedApi = createFakeApi(prefixedState);
    await renderApp(
      "/apps/authorize?slug=sales-app&name=Sales%20App&state=s123&challenge=c456&returnUrl=https%3A%2F%2Fapp-sales-app.example.net%2F_doug%2Fauth%2Fcallback",
      { api: prefixedApi },
    );
    await settle(8);
    expect(screen().getByRole("heading", { name: "Entrar em Sales App" })).toBeTruthy();
    cleanup();
    await renderApp(
      "/apps/authorize?slug=sales-app&state=s123&challenge=c456&returnUrl=https%3A%2F%2Fsales-app.example.net%2F_doug%2Fauth%2Fcallback",
      { api: prefixedApi },
    );
    await settle(8);
    expect(screen().getByText("Este link de acesso está incompleto ou expirou.")).toBeTruthy();
  });
});

// ee895cf85c. Publishing and editing are independent in the full app.
for (const [canChange, canPublish] of product([false, true], [false, true])) {
  test(`app actions with change=${canChange} and publish=${canPublish}`, async () => {
    const state = seedLocalAppsState();
    const api = createFakeApi(state);
    const html = (await api.artifacts.list(ORG_ID)).find((a) => a.kind === "html");
    if (!html) throw new Error("Missing HTML fixture");
    const { app } = await api.localApps.save(ORG_ID, { artifactId: html.id, name: "Radar" });
    const stored = fakeLocalAppsOf.get(api)?.entries.get(app.id);
    if (!stored) throw new Error("App missing from fake store");
    Object.assign(stored.app, { canChange, canPublish });
    await renderApp(`/org/${ORG_ID}/apps/${app.id}`, { api });
    await settle(10);
    expect(Boolean(screen().queryByRole("button", { name: "Publicar" }))).toBe(canPublish);
    const more = screen().getByRole("button", { name: "Mais ações" });
    more.focus();
    fireEvent.keyDown(more, { key: "Enter" });
    fireEvent.keyUp(more, { key: "Enter" });
    await settle(4);
    const menu = within(screen().getByRole("menu"));
    exhaust(
      [
        ["Banco de dados e Usuários", canPublish],
        ["Renomear", canChange],
      ] as const,
      ([name, allowed]) => {
        expect(Boolean(menu.queryByRole("menuitem", { name }))).toBe(allowed);
      },
    );
    if (!canChange) return;
    await click(menu.getByRole("menuitem", { name: "Renomear" }));
    for (const draft of ["Descartar", " ", "  Radar ", "  Radar 2  "]) {
      if (draft !== "Descartar") await pickMenu(document.body, "Mais ações", "Renomear");
      const field = screen().getByLabelText("Renomear") as HTMLInputElement;
      expect(field.value).toBe("Radar");
      fireEvent.change(field, { target: { value: draft } });
      if (draft === "Descartar") fireEvent.keyDown(field, { key: "Escape" });
      else if (field.form) fireEvent.submit(field.form);
      await settle(6);
      expect(screen().queryByLabelText("Renomear")).toBeNull();
      expect(stored.app.name).toBe(draft.includes("2") ? "Radar 2" : "Radar");
    }
  });
}
