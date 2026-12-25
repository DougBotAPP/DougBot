import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHomeWidgetStateOps } from "@dougbot/ui/home-widgets";
import { setCookieJar } from "../../electron/main/cookies";
import * as manager from "../../electron/main/home-widgets/manager";
import { WidgetStore } from "../../electron/main/home-widgets/store";
import { widgetPlace } from "../../electron/main/home-widgets/windows";
import { checked } from "../../electron/main/main-window";
import { configurePaths } from "../../electron/main/paths";
import type { WidgetSurfaceState } from "../../electron/shared/home-widgets";

const ORIGIN = "http://127.0.0.1:8487";
const ORG = "11111111-1111-4111-8111-111111111111";
const WIDGET = "22222222-2222-4222-8222-222222222222";
const TOKEN = `hw_${"a".repeat(64)}`;

interface FakeServer {
  installed: boolean;
  token: string;
  installId: string | null;
  paused: boolean;
  snapshotStatus: number;
  stateStatus: number;
  refreshHttpStatus: number;
  refreshResultStatus: string;
  widgetDeleted: boolean;
  state: Record<string, unknown>;
  stateRev: number;
  data: Record<string, unknown>;
  title: string;
  opsSeen: string[];
  opIds: Set<string>;
  calls: Array<{ method: string; path: string; body: unknown }>;
  actionConfirmed: boolean;
  fetch: typeof fetch;
}

function server(): FakeServer {
  const s: FakeServer = {
    installed: false,
    token: TOKEN,
    installId: null,
    paused: false,
    snapshotStatus: 200,
    stateStatus: 200,
    refreshHttpStatus: 200,
    refreshResultStatus: "ok",
    widgetDeleted: false,
    state: { agua: 3, goal: 8 },
    stateRev: 1,
    data: {},
    title: "Contador de água",
    opsSeen: [],
    opIds: new Set(),
    calls: [],
    actionConfirmed: false,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      s.calls.push({ method, path: `${url.pathname}${url.search}`, body });
      const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
      const orgBase = `/api/app/organizations/${ORG}/home-widgets`;
      if (method === "POST" && url.pathname === `${orgBase}/${WIDGET}/installs`) {
        const platform = (body as { platform?: string })?.platform;
        if (platform !== "desktop") return json(400, { error: { code: "invalid", message: "platform" } });
        s.installed = true;
        s.installId = "install-1";
        s.paused = false;
        return json(201, {
          token: s.token,
          install: { id: "install-1", platform: "desktop", active: true, pausedAt: null },
        });
      }
      const pause = url.pathname.match(new RegExp(`${orgBase}/${WIDGET}/installs/([^/]+)/pause$`));
      if (method === "POST" && pause) {
        const paused = (body as { paused?: boolean })?.paused === true;
        const wasPaused = s.paused;
        s.paused = paused;
        return json(200, {
          install: { id: pause[1], active: !paused, pausedAt: paused ? new Date().toISOString() : null },
          routinePaused: paused && !wasPaused,
          routineResumed: !paused && wasPaused,
        });
      }
      const removeInstall = url.pathname.match(new RegExp(`${orgBase}/${WIDGET}/installs/([^/]+)$`));
      if (method === "DELETE" && removeInstall) {
        s.installed = false;
        return json(200, { removed: true, routinePaused: true });
      }
      if (method === "DELETE" && url.pathname === `${orgBase}/${WIDGET}`) {
        s.widgetDeleted = true;
        s.installed = false;
        return json(200, { deleted: true });
      }
      if (method === "GET" && url.pathname === `${orgBase}/${WIDGET}`) {
        if (s.widgetDeleted) return json(404, { error: { code: "home_widget.not_found", message: "not found" } });
        if (!s.installed) return json(401, { error: { code: "unauthorized", message: "signed out" } });
        return json(200, { widget: { id: WIDGET, title: s.title } });
      }
      if (method === "POST" && url.pathname === `${orgBase}/${WIDGET}/refresh`) {
        if (s.refreshHttpStatus !== 200) {
          return json(s.refreshHttpStatus, {
            error: { code: "home_widget.refresh_failed", message: "refresh failed" },
          });
        }
        if (s.refreshResultStatus === "ok") {
          s.title = "Contador de água atualizado";
          s.stateRev += 1;
        }
        return json(200, { widget: { id: WIDGET, title: s.title }, result: { status: s.refreshResultStatus } });
      }
      const runtimeBase = `/api/home-widgets/v1/${s.token}`;
      if (url.pathname.startsWith("/api/home-widgets/v1/")) {
        const token = url.pathname.split("/")[4] ?? "";
        if (token !== s.token || !s.installed || s.paused || s.widgetDeleted)
          return json(401, { error: { code: "home_widget.token_invalid", message: "invalid" } });
      }
      if (method === "GET" && url.pathname === `${runtimeBase}/snapshot`) {
        if (s.snapshotStatus !== 200) {
          return json(s.snapshotStatus, { error: { code: "internal_error", message: "broken" } });
        }
        const etag = `"hw-1-${s.stateRev}-1"`;
        if ((init?.headers as Record<string, string> | undefined)?.["If-None-Match"] === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        return json(
          200,
          {
            id: WIDGET,
            title: s.title,
            titleText: s.title,
            specRev: 1,
            manifestRev: 0,
            permissionRev: 1,
            status: "ok",
            failureCode: null,
            failureDetail: null,
            spec: {
              version: 1,
              title: s.title,
              icon: "counter",
              accent: "blue",
              platforms: ["ios", "android", "web", "desktop"],
              kind: "local",
              template: "agua",
              skin: "paper",
              example: true,
              connector: null,
              stateSchema: {
                agua: { type: "counter", initial: 3, min: 0, max: 20, label: "Copos hoje" },
                goal: { type: "counter", initial: 8, min: 1, max: 16, label: "Meta" },
              },
              actions: { drink: { kind: "state", label: "Somar um copo", ops: [{ op: "inc", path: "agua", by: 1 }] } },
              blocks: [{ id: "t", type: "text", style: "title", text: s.title }],
            },
            data: s.data,
            stateSchema: {
              agua: { type: "counter", initial: 3, min: 0, max: 20, label: "Copos hoje" },
              goal: { type: "counter", initial: 8, min: 1, max: 16, label: "Meta" },
            },
            state: s.state,
            stateRev: s.stateRev,
            summary: "",
            updatedAt: new Date().toISOString(),
            refreshAfter: new Date().toISOString(),
            answer: null,
            theme: "dark",
            permission: "none",
            permissionRequired: false,
            locked: false,
            questionCount: 0,
            questionLimit: 30,
          },
          { etag },
        );
      }
      if (method === "POST" && url.pathname === `${runtimeBase}/state`) {
        if (s.stateStatus !== 200) return json(s.stateStatus, { error: { code: "internal_error", message: "broken" } });
        const ops = ((body as { ops?: Array<Record<string, unknown>> })?.ops ?? []).filter((op) => {
          const id = String(op.opId);
          if (s.opIds.has(id)) return false;
          s.opIds.add(id);
          s.opsSeen.push(id);
          return true;
        }) as never[];
        const schema = {
          agua: { type: "counter" as const, initial: 3, min: 0, max: 20 },
          goal: { type: "counter" as const, initial: 8, min: 1, max: 16 },
        };
        const applied = applyHomeWidgetStateOps(schema, s.state, ops);
        if (!applied.ok) return json(422, { error: { code: "home_widget.invalid_state", message: "bad" } });
        s.state = applied.state;
        s.stateRev += 1;
        return json(200, { state: s.state, stateRev: s.stateRev, applied: ops.length, deduped: 0 });
      }
      if (method === "POST" && url.pathname === `${runtimeBase}/ask`) {
        return json(200, {
          answer: "Hoje você registrou 4 de 8 copos de água.",
          at: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          used: 1,
          limit: 30,
        });
      }
      if (method === "POST" && url.pathname === `${runtimeBase}/actions/mark_sent`) {
        const confirm = (body as { confirm?: boolean })?.confirm === true;
        if (!confirm) {
          return json(200, {
            ok: false,
            status: "pending_confirmation",
            requiresConfirm: true,
            message: "Confirme no app para executar esta ação.",
          });
        }
        s.actionConfirmed = true;
        s.data = { ...s.data, updatedAt: "15:00" };
        return json(200, {
          ok: true,
          status: "done",
          message: "Pedido #1043 marcado como enviado",
          dataPatch: s.data,
        });
      }
      return json(404, { error: { code: "not_found", message: "route" } });
    }) as typeof fetch,
  };
  return s;
}

function recordingAdapter() {
  const opened: string[] = [];
  const pushes: WidgetSurfaceState[] = [];
  const closed: string[] = [];
  const focused: string[] = [];
  const resized: Array<{ key: string; width: number; height: number }> = [];
  const pages: string[] = [];
  const notices: Array<{ origin: string; type: string; orgId: string; widgetId: string }> = [];
  const adapter: manager.WidgetWindowAdapter = {
    open: (key) => void opened.push(key),
    push: (_key, state) => void pushes.push(state),
    close: (key) => void closed.push(key),
    focus: (key) => void focused.push(key),
    resize: (key, width, height) => void resized.push({ key, width, height }),
    openPage: (url) => void pages.push(url),
    openExternal: () => {},
    notifyMainPages: (origin, payload) => void notices.push({ origin, ...payload }),
  };
  return { adapter, opened, pushes, closed, focused, resized, pages, notices };
}

async function waitFor(ready: () => boolean, ms = 1500): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met");
}

let dir = "";
let originalFetch: typeof fetch;
let fake: FakeServer;
let rec: ReturnType<typeof recordingAdapter>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dougbot-widgets-"));
  configurePaths({
    home: dir,
    platform: "linux",
    env: { XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local/share") },
    resources: null,
  });
  manager.resetHomeWidgetsForTests();
  fake = server();
  originalFetch = globalThis.fetch;
  setCookieJar({ get: async () => [], remove: async () => {} });
  globalThis.fetch = fake.fetch;
  rec = recordingAdapter();
  manager.setWidgetWindowAdapter(rec.adapter);
});

afterEach(() => {
  manager.resetHomeWidgetsForTests();
  setCookieJar(null);
  globalThis.fetch = originalFetch;
  configurePaths(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("desktop widget surfaces", () => {
  test("add creates one desktop installation and window, never duplicates, and syncs the snapshot", async () => {
    const info = await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    expect(info.active).toBe(true);
    expect(rec.opened).toHaveLength(1);
    expect(fake.calls.filter((c) => c.path.endsWith("/installs"))).toHaveLength(1);
    const installCall = fake.calls.find((c) => c.path.endsWith("/installs"));
    const installBody = installCall?.body as { platform?: string; deviceId?: string } | undefined;
    expect(installBody?.platform).toBe("desktop");
    expect(installBody?.deviceId).toStartWith("desktop-");
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    expect(manager.getSurfaceState(key).title).toBe("Contador de água");
    expect(manager.getSurfaceState(key).status).toBe("ready");
    expect(manager.getSurfaceState(key).state).toEqual({ agua: 3, goal: 8 });
    expect(rec.notices.some((n) => n.type === "changed")).toBe(true);

    const again = await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    expect(again.active).toBe(true);
    expect(rec.opened).toHaveLength(1);
    expect(rec.focused).toContain(key);
    expect(fake.calls.filter((c) => c.path.endsWith("/installs"))).toHaveLength(1);
    expect(manager.listDesktopWidgets(ORG, ORIGIN)).toHaveLength(1);
    expect(manager.listDesktopWidgets(ORG, ORIGIN)[0]?.title).toBe("Contador de água");
  });

  test("state op is optimistic, queued with opId and cleared after sync; second snapshot returns 304", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    const before = rec.pushes.length;
    const next = manager.applyUserOps(key, [{ path: "agua", op: "inc", by: 1 }]);
    expect(next.state.agua).toBe(4);
    expect(next.queueCount).toBe(1);
    expect(rec.pushes.length).toBeGreaterThan(before);
    await waitFor(() => manager.getSurfaceState(key).queueCount === 0);
    expect(fake.state.agua).toBe(4);
    expect(fake.opsSeen).toHaveLength(1);
    expect(fake.opsSeen[0]).toStartWith("dw-");
    expect(manager.getSurfaceState(key).state.agua).toBe(4);
    expect(manager.getSurfaceState(key).syncedAt).not.toBeNull();
    const snapshotCallsBefore = fake.calls.filter((c) => c.path.endsWith("/snapshot")).length;
    await manager.refreshWidget(key);
    expect(fake.calls.filter((c) => c.path.endsWith("/snapshot")).length).toBe(snapshotCallsBefore + 1);
  });

  test("offline keeps cached state and queue across a restart, then syncs when back online", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    fake.stateStatus = 500;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    manager.applyUserOps(key, [{ path: "agua", op: "inc", by: 1 }]);
    await waitFor(() => manager.getSurfaceState(key).queueCount === 1 && manager.getSurfaceState(key).offline);
    const stored = new WidgetStore();
    const saved = stored.get(ORG, WIDGET);
    expect(saved?.queue).toHaveLength(1);
    expect(saved?.state.agua).toBe(4);
    expect(saved?.snapshot?.id).toBe(WIDGET);

    // Restart: the active widget reopens from cache with its queue intact.
    fake.stateStatus = 200;
    manager.resetHomeWidgetsForTests();
    rec = recordingAdapter();
    manager.setWidgetWindowAdapter(rec.adapter);
    globalThis.fetch = fake.fetch;
    manager.restoreActiveWidgets();
    expect(rec.opened).toEqual([key]);
    const restored = manager.getSurfaceState(key);
    expect(restored.snapshot?.id).toBe(WIDGET);
    expect(restored.state.agua).toBe(4);
    expect(restored.queueCount).toBe(1);
    await waitFor(() => manager.getSurfaceState(key).queueCount === 0);
    expect(manager.getSurfaceState(key).offline).toBe(false);
    // The counter added offline was applied once (the earlier network failure never reached the server).
    expect(fake.state.agua).toBe(4);
  });

  test("failed snapshot keeps data, shows a friendly message and a later refresh clears it", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    fake.snapshotStatus = 500;
    await manager.refreshWidget(key);
    const failed = manager.getSurfaceState(key);
    expect(failed.snapshot?.id).toBe(WIDGET);
    expect(failed.error).toBe("Não foi possível atualizar, mostrando o último salvo.");
    expect(failed.status).toBe("ready");
    fake.snapshotStatus = 200;
    fake.title = "Contador de água novo";
    fake.stateRev += 1;
    await manager.refreshWidget(key);
    const ok = manager.getSurfaceState(key);
    expect(ok.error).toBeNull();
    expect(ok.title).toBe("Contador de água novo");
    expect(ok.snapshot?.title).toBe("Contador de água novo");
  });

  test("401 clears cache and asks to sign in; 404 closes and forgets the widget", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    fake.installed = false;
    manager.applyUserOps(key, [{ path: "agua", op: "inc", by: 1 }]);
    await waitFor(() => manager.getSurfaceState(key).status === "unauthorized");
    const state = manager.getSurfaceState(key);
    expect(state.snapshot).toBeNull();
    expect(state.state).toEqual({});
    expect(state.queueCount).toBe(0);
    expect(state.error).toBe("Sessão expirada · Entre novamente no DougBot");
    expect(new WidgetStore().get(ORG, WIDGET)?.snapshot).toBeNull();

    // Deleted elsewhere: the runtime snapshot answers 404, closing the surface and forgetting the local entry.
    manager.forgetLocalWidget(ORIGIN, ORG, WIDGET);
    fake.installed = true;
    fake.widgetDeleted = false;
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/snapshot")) return new Response("{}", { status: 404 });
      return realFetch(input, init);
    }) as typeof fetch;
    await manager.refreshWidget(key);
    expect(rec.closed).toContain(key);
    expect(new WidgetStore().get(ORG, WIDGET)).toBeNull();
    expect(manager.listDesktopWidgets(ORG, ORIGIN)).toHaveLength(0);
  });

  test("management: edit, pause/activate, remove, delete, size and theme", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);

    await manager.manageWidget(key, "edit", {});
    expect(rec.pages.at(-1)).toBe(`${ORIGIN}/org/${ORG}/widgets#/widget/${WIDGET}`);

    const paused = await manager.manageWidget(key, "pause", {});
    expect(paused.widget?.active).toBe(false);
    expect(paused.routinePaused).toBe(true);
    expect(manager.getSurfaceState(key).status).toBe("inactive");
    expect(rec.closed).toHaveLength(0);
    const storedPaused = new WidgetStore().get(ORG, WIDGET);
    expect(storedPaused?.active).toBe(false);
    expect(storedPaused?.token).toBe(TOKEN);
    expect(storedPaused?.state).toEqual({ agua: 3, goal: 8 });

    const active = await manager.manageWidget(key, "activate", {});
    expect(active.widget?.active).toBe(true);
    expect(active.routineResumed).toBe(true);
    expect(manager.getSurfaceState(key).status).toBe("ready");

    const sized = await manager.manageWidget(key, "setSize", { size: "g" });
    expect(sized.widget?.size).toBe("g");
    expect(rec.resized.at(-1)).toMatchObject({ key, width: 384, height: 548 });
    const themed = await manager.manageWidget(key, "setTheme", { theme: "light" });
    expect(themed.widget?.theme).toBe("light");
    expect(manager.getSurfaceState(key).theme).toBe("light");
    expect(new WidgetStore().get(ORG, WIDGET)?.size).toBe("g");
    const otherOrigin = "https://other.invalid";
    expect(manager.listDesktopWidgets(ORG, otherOrigin)).toEqual([]);
    expect(() => manager.setDesktopAppearance(otherOrigin, ORG, WIDGET, "p", "size")).toThrow();
    manager.forgetLocalWidget(otherOrigin, ORG, WIDGET);
    manager.setDesktopAppearance(ORIGIN, ORG, WIDGET, "p", "size");
    manager.setDesktopAppearance(ORIGIN, ORG, WIDGET, "dark", "theme");
    expect(manager.getSurfaceState(key)).toMatchObject({ size: "p", theme: "dark" });
    expect(new WidgetStore().get(ORG, WIDGET)?.theme).toBe("dark");

    await manager.manageWidget(key, "remove", {});
    expect(rec.closed).toContain(key);
    expect(new WidgetStore().get(ORG, WIDGET)).toBeNull();
    expect(fake.installed).toBe(false);
  });

  test("floating refresh posts to /refresh then polls the snapshot and maps failures", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    const refreshPath = `/api/app/organizations/${ORG}/home-widgets/${WIDGET}/refresh`;
    const snapshots = () => fake.calls.filter((c) => c.method === "GET" && c.path.endsWith("/snapshot")).length;
    const before = snapshots();

    const ok = await manager.manageWidget(key, "refresh", {});
    expect(ok.refreshed).toBe(true);
    expect(ok.refreshStatus).toBe("ok");
    const refreshCall = fake.calls.find((c) => c.method === "POST" && c.path === refreshPath);
    expect(refreshCall).toBeTruthy();
    expect(refreshCall?.body).toEqual({});
    expect(snapshots()).toBe(before + 1);
    expect(manager.getSurfaceState(key).title).toBe("Contador de água atualizado");

    fake.refreshResultStatus = "failed";
    const failed = await manager.manageWidget(key, "refresh", {});
    expect(failed.refreshed).toBe(false);
    expect(failed.refreshStatus).toBe("failed");

    fake.refreshHttpStatus = 401;
    await expect(manager.manageWidget(key, "refresh", {})).rejects.toBe("Sessão expirada · Entre novamente no DougBot");
    fake.refreshHttpStatus = 403;
    await expect(manager.manageWidget(key, "refresh", {})).rejects.toBe("Sem permissão para atualizar este widget");
    fake.refreshHttpStatus = 404;
    await expect(manager.manageWidget(key, "refresh", {})).rejects.toBe("Widget não encontrado");
    fake.refreshHttpStatus = 500;
    await expect(manager.manageWidget(key, "refresh", {})).rejects.toBe("Não foi possível atualizar agora");

    fake.refreshHttpStatus = 200;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    try {
      await expect(manager.manageWidget(key, "refresh", {})).rejects.toBe("Atualizar precisa de internet");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("delete from the surface calls the app API and forgets local state; ask and write action work", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);

    const answer = await manager.askWidget(key, "Quantos copos bebi?");
    expect(answer.answer).toContain("4 de 8");
    expect(manager.getSurfaceState(key).answer?.text).toContain("4 de 8");
    expect(manager.getSurfaceState(key).questionCount).toBe(1);
    await expect(manager.askWidget(key, "x".repeat(501))).rejects.toBe("Pergunta inválida (máximo 500 caracteres).");

    const pending = await manager.runWidgetAction(key, "mark_sent", false);
    expect(pending.status).toBe("pending_confirmation");
    const done = await manager.runWidgetAction(key, "mark_sent", true);
    expect(done.status).toBe("done");
    expect(fake.actionConfirmed).toBe(true);
    expect(manager.getSurfaceState(key).snapshot?.data.updatedAt).toBe("15:00");

    await manager.manageWidget(key, "delete", {});
    expect(fake.widgetDeleted).toBe(true);
    expect(rec.closed).toContain(key);
    expect(new WidgetStore().get(ORG, WIDGET)).toBeNull();
  });

  test("bounds survive restart; inactive widgets do not reopen until activated again", async () => {
    await manager.addToDesktop(ORIGIN, ORG, WIDGET);
    const key = manager.widgetKey(ORG, WIDGET);
    await waitFor(() => manager.getSurfaceState(key).snapshot !== null);
    manager.rememberBounds(key, { x: 50, y: 70, width: 410, height: 500 });
    expect(new WidgetStore().get(ORG, WIDGET)?.bounds).toEqual({ x: 50, y: 70, width: 410, height: 500 });
    manager.resizeWidgetWindow(key, 9999, 10);
    expect(new WidgetStore().get(ORG, WIDGET)?.bounds?.width).toBe(840);
    expect(new WidgetStore().get(ORG, WIDGET)?.bounds?.height).toBe(236);
    await manager.manageWidget(key, "pause", {});

    manager.resetHomeWidgetsForTests();
    rec = recordingAdapter();
    manager.setWidgetWindowAdapter(rec.adapter);
    manager.restoreActiveWidgets();
    expect(rec.opened).toHaveLength(0);
    expect(manager.listDesktopWidgets(ORG, ORIGIN)[0]?.active).toBe(false);
    const raw = readFileSync(join(dir, ".config", "app.dougbot.desktop", "home-widgets-desktop.json"), "utf8");
    expect(raw).toContain(TOKEN);
  });
});

test("widgetPlace keeps saved bounds and lays new widgets in a grid without overlap on a 1440x900 desktop", () => {
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  const a = widgetPlace({ bounds: null, size: "m" }, 0, area);
  const b = widgetPlace({ bounds: null, size: "m" }, 1, area);
  const c = widgetPlace({ bounds: null, size: "m" }, 2, area);
  const d = widgetPlace({ bounds: null, size: "m" }, 3, area);
  expect(a).toMatchObject({ x: 12, y: 12, width: 384, height: 430 });
  expect(b).toMatchObject({ x: 408, y: 12 });
  expect(c).toMatchObject({ x: 804, y: 12 });
  expect(d).toMatchObject({ x: 12, y: 454 });
  const saved = widgetPlace({ bounds: { x: 120, y: 140, width: 410, height: 500 }, size: "m" }, 3, area);
  expect(saved).toEqual({ x: 120, y: 140, width: 410, height: 500 });
  // A saved frame is kept inside the desktop's bounds.
  const clamped = widgetPlace({ bounds: { x: 3000, y: 3000, width: 410, height: 500 }, size: "m" }, 0, area);
  expect(clamped.x).toBeLessThanOrEqual(area.width - 80);
  expect(clamped.y).toBeLessThanOrEqual(area.height - 80);
});

test("this_mac home widget requests validate ids, booleans and the initial theme", () => {
  expect(checked({ kind: "homeWidgetList", orgId: ORG })).toEqual({ kind: "homeWidgetList", orgId: ORG });
  expect(checked({ kind: "homeWidgetAddToDesktop", orgId: ORG, widgetId: WIDGET })).toEqual({
    kind: "homeWidgetAddToDesktop",
    orgId: ORG,
    widgetId: WIDGET,
    theme: "dark",
  });
  const add = { kind: "homeWidgetAddToDesktop", orgId: ORG, widgetId: WIDGET };
  const appearance = { ...add, kind: "homeWidgetAppearance", field: "size", value: "xl" };
  expect(checked(appearance)).toEqual(appearance);
  expect(() => checked({ ...appearance, value: "light" })).toThrow();
  expect(checked({ ...add, theme: "light" })).toEqual({ ...add, theme: "light" });
  expect(checked({ ...add, theme: "unknown" })).toEqual({ ...add, theme: "dark" });
  expect(checked({ kind: "homeWidgetSetActive", orgId: ORG, widgetId: WIDGET, active: true })).toEqual({
    kind: "homeWidgetSetActive",
    orgId: ORG,
    widgetId: WIDGET,
    active: true,
  });
  expect(() => checked({ kind: "homeWidgetAddToDesktop", orgId: ORG, widgetId: "../bad" })).toThrow("bad widget id");
  expect(() => checked({ kind: "homeWidgetList", orgId: "not an org" })).toThrow("bad organization id");
});

test("WidgetStore coalesces rapid async saves, writes compact atomic JSON with 0o600 permissions, and flushes cleanly", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "dougbot-widget-store-"));
  try {
    const store = new WidgetStore(storeDir);
    for (let i = 0; i < 25; i += 1) {
      store.put({
        orgId: ORG,
        widgetId: WIDGET,
        origin: ORIGIN,
        title: `Rev ${i}`,
        icon: "widgets",
        installId: "inst-1",
        token: TOKEN,
        active: true,
        size: "m",
        theme: "dark",
        bounds: { x: i * 10, y: i * 5, width: 384, height: 430 },
        snapshot: null,
        etag: null,
        state: { count: i },
        stateRev: i,
        queue: [],
        answer: null,
        questionCount: 0,
        questionLimit: 30,
        pausedAt: null,
        addedAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
        syncedAt: null,
      });
    }
    await store.flush();
    const raw = readFileSync(store.path, "utf8");
    // Compact JSON (no pretty indentation bloat) with the latest coalesced state.
    expect(raw.includes("\n")).toBe(false);
    const parsed = JSON.parse(raw) as {
      widgets: Record<string, { title: string; bounds: { x: number }; stateRev: number }>;
    };
    const saved = parsed.widgets[`${ORG}:${WIDGET}`];
    expect(saved?.title).toBe("Rev 24");
    expect(saved?.bounds.x).toBe(240);
    expect(saved?.stateRev).toBe(24);
    // No leftover temp files after atomic rename.
    const leftoverTmp = readdirSync(storeDir).filter((f) => f.includes(".tmp-"));
    expect(leftoverTmp).toEqual([]);
    if (process.platform !== "win32") {
      expect(statSync(store.path).mode & 0o777).toBe(0o600);
    }
    // Explicit synchronous flush for shutdown writes immediately.
    const entry = store.get(ORG, WIDGET);
    expect(entry).not.toBeNull();
    if (entry) entry.title = "Shutdown State";
    store.save();
    store.flushSync();
    expect(readFileSync(store.path, "utf8")).toContain("Shutdown State");
    store.dispose();
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});
