import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as api from "../../electron/main/api";
import { setCookieJar } from "../../electron/main/cookies";
import * as island from "../../electron/main/island";
import * as notch from "../../electron/main/notch";
import * as paths from "../../electron/main/paths";
import * as servers from "../../electron/main/servers";
import { registerPage, resetPages } from "../../electron/main/windows";
import type { ServerWorkspaces } from "../../electron/shared/types";

describe("island.tell concurrent fetch and enrich", () => {
  const srv = "https://srv.example.com";
  let home = "";
  let realFetch: typeof fetch;
  let emitted: unknown[] = [];

  beforeEach(async () => {
    realFetch = globalThis.fetch;
    emitted = [];
    home = mkdtempSync(join(tmpdir(), "dougbot-island-"));
    const appSupport = join(home, "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(appSupport, { recursive: true });
    writeFileSync(join(appSupport, "servers.json"), JSON.stringify({ current: srv, servers: [srv] }));
    paths.configurePaths({ home, platform: "darwin", env: {}, resources: null });
    servers.load();
    notch.resetNotch();
    notch.provideNative({ findNotch: () => null });

    const screen = Object.assign(new EventEmitter(), {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 25, width: 1440, height: 875 },
      }),
    });
    class FakeBrowserWindow extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), {
        id: 201,
        isDestroyed: () => false,
        send: () => {},
        loadURL: () => Promise.resolve(),
        setWindowOpenHandler: () => {},
      });
      destroyed = false;
      isDestroyed() {
        return this.destroyed;
      }
      isVisible() {
        return !this.destroyed;
      }
      loadURL() {
        return Promise.resolve();
      }
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setHiddenInMissionControl() {}
      setHasShadow() {}
      setIgnoreMouseEvents() {}
      setFocusable() {}
      setBounds() {}
      showInactive() {}
      hide() {}
      close() {
        this.destroyed = true;
      }
      destroy() {
        this.destroyed = true;
      }
    }
    api.provideApi({
      screen: screen as never,
      BrowserWindow: FakeBrowserWindow as never,
      powerMonitor: new EventEmitter() as never,
    });
    await notch.setEnabled(true);
    registerPage("notch", {
      id: 201,
      isDestroyed: () => false,
      send: (_ch, payload) => {
        emitted.push(payload);
      },
    });
    setCookieJar({
      get: async () => [{ name: "sid", value: "1", domain: "srv.example.com", path: "/", secure: true }],
      remove: async () => {},
    });
    island.resetIsland();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    setCookieJar(null);
    island.resetIsland();
    notch.resetNotch();
    resetPages();
    api.provideApi(null);
    paths.configurePaths(null);
    rmSync(home, { recursive: true, force: true });
  });

  test("fetches unread-grown orgs and enrich endpoints concurrently while preserving tie-break order", async () => {
    let notifInFlight = 0;
    let maxNotifInFlight = 0;
    let enrichInFlight = 0;
    let maxEnrichInFlight = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/notifications")) {
        notifInFlight++;
        maxNotifInFlight = Math.max(maxNotifInFlight, notifInFlight);
        // Make org0 finish SLOWER than org1, with identical timestamp: org0 must still win tie-break.
        await new Promise((r) => setTimeout(r, url.includes("/org0/") ? 20 : 5));
        notifInFlight--;
        const orgId = /organizations\/(org\d+)\//.exec(url)?.[1] ?? "org0";
        return new Response(
          JSON.stringify({
            items: [
              {
                id: `notif-${orgId}`,
                kind: "approval",
                actors: [{ type: "agent", id: "agent1" }],
                source: { channelId: "ch1", approvalId: "appr1" },
                latest: { text: `Need approval in ${orgId}` },
                updatedAt: "2026-12-20T10:00:00.000Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      enrichInFlight++;
      maxEnrichInFlight = Math.max(maxEnrichInFlight, enrichInFlight);
      await new Promise((r) => setTimeout(r, 15));
      enrichInFlight--;
      if (url.endsWith("/agents")) {
        return new Response(JSON.stringify({ agents: [{ id: "agent1", name: "Ada" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: "pending", routine: true, title: "Deploy" }), { status: 200 });
    }) as typeof fetch;

    const orgs = (unread: number) => [
      { id: "org0", name: "Org 0", logo: null, unread, waiting: 0, pair: false },
      { id: "org1", name: "Org 1", logo: null, unread, waiting: 0, pair: false },
      { id: "org2", name: "Org 2", logo: null, unread, waiting: 0, pair: false },
    ];
    const before: ServerWorkspaces[] = [{ server: srv, signedIn: true, orgs: orgs(1), here: false, agentsHere: false }];
    const after: ServerWorkspaces[] = [{ server: srv, signedIn: true, orgs: orgs(2), here: false, agentsHere: false }];

    await island.tell(before, after);
    expect(maxNotifInFlight).toBe(3);
    expect(maxEnrichInFlight).toBe(2);
    expect(emitted).toHaveLength(1);
    const sent = emitted[0] as { event: string; payload: island.IslandMessage };
    expect(sent.event).toBe(island.MESSAGE_EVENT);
    expect(sent.payload.orgId).toBe("org0");
    expect(sent.payload.id).toBe("notif-org0");
    expect(sent.payload.agent).toEqual({ id: "agent1", name: "Ada" });
    expect(sent.payload.approval).toEqual({ id: "appr1", routine: true, title: "Deploy" });
  });
});
