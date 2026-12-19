import { afterEach, describe, expect, test } from "bun:test";
import { provideApi } from "../../electron/main/api";
import { CoverView, resetCover } from "../../electron/main/cover";
import { parseHere, resetLocalServer } from "../../electron/main/local-server";
import { coverForFailedLoad } from "../../electron/main/main-window";
import { localStamp, nightlyDue } from "../../electron/main/server-folder";

afterEach(() => {
  resetCover();
  resetLocalServer();
  provideApi(null);
});

function fakeElectron() {
  const fakeView = () => ({
    webContents: {
      id: 99,
      isDestroyed: () => false,
      isLoading: () => false,
      on: () => {},
      once: () => {},
      removeListener: () => {},
      setWindowOpenHandler: () => {},
      loadURL: () => Promise.resolve(),
      executeJavaScript: () => Promise.resolve(),
      focus: () => {},
      stop: () => {},
      close: () => {},
    },
    setBackgroundColor: () => {},
    setBounds: () => {},
    setVisible: () => {},
  });
  provideApi({
    nativeTheme: { shouldUseDarkColors: true } as unknown as typeof import("electron").nativeTheme,
    WebContentsView: class {
      constructor() {
        Object.assign(this, fakeView());
      }
    } as unknown as typeof import("electron").WebContentsView,
  });
}

describe("local server recovery and first-day nightly backup guard", () => {
  test("parseHere preserves installed_on so setup day skips catch-up nightly backup", () => {
    const today = localStamp().slice(0, 10);
    const parsed = parseHere(JSON.stringify({ run: true, owner: true, installed_on: today }));
    expect(parsed.installed_on).toBe(today);
    // On the setup day (after 03:00, with no backups yet), nightlyDue must be false when tried === installed_on.
    expect(nightlyDue(`${today}-134445`, null, parsed.installed_on ?? null)).toBe(false);
    // The next day it runs normally.
    expect(nightlyDue("2099-12-31-031500", null, parsed.installed_on ?? null)).toBe(true);
  });

  test("coverForFailedLoad covers main-frame connection failures and ignores ERR_ABORTED and subframes", () => {
    expect(coverForFailedLoad(-102, true)).toBe(true); // ERR_CONNECTION_REFUSED
    expect(coverForFailedLoad(-3, true)).toBe(false); // ERR_ABORTED
    expect(coverForFailedLoad(-102, false)).toBe(false); // subframe
  });

  test("CoverView.loadFailed keeps the cover up across did-stop-loading after a painted page fails", () => {
    fakeElectron();
    const cover = new CoverView({
      id: 1,
      site: () => new URL("http://127.0.0.1:4310"),
      partition: "",
      window: {
        isDestroyed: () => false,
        isFocused: () => true,
        getContentSize: () => [1024, 720],
        contentView: { addChildView: () => {}, removeChildView: () => {}, children: [] },
        on: () => {},
        removeListener: () => {},
        webContents: {
          focus: () => {},
          isDestroyed: () => false,
          loadURL: () => Promise.resolve(),
          getURL: () => "chrome-error://chromewebdata/",
        },
      } as unknown as ConstructorParameters<typeof CoverView>[0]["window"],
    });
    cover.pageReady("dark");
    cover.loadFailed();
    cover.loadSettled();
    expect(cover.covering()).toBe(true);
  });

  test("CoverView.serverHereReady reloads a window stuck on chrome-error:// and notifies a live recovered window", async () => {
    fakeElectron();
    const loads: string[] = [];
    const scripts: string[] = [];
    let currentUrl = "chrome-error://chromewebdata/";
    const readyCheck = { isHere: () => true, answersWithin: async () => true };

    const cover = new CoverView({
      id: 2,
      site: () => new URL("http://127.0.0.1:4310"),
      partition: "",
      window: {
        isDestroyed: () => false,
        isFocused: () => true,
        getContentSize: () => [1024, 720],
        contentView: { addChildView: () => {}, removeChildView: () => {}, children: [] },
        on: () => {},
        removeListener: () => {},
        webContents: {
          focus: () => {},
          isDestroyed: () => false,
          loadURL: (url: string) => {
            loads.push(url);
            return Promise.resolve();
          },
          getURL: () => currentUrl,
          executeJavaScript: (code: string) => {
            scripts.push(code);
            return Promise.resolve();
          },
        },
      } as unknown as ConstructorParameters<typeof CoverView>[0]["window"],
    });

    // Case 1: window drifted to chrome-error:// without the cover showing -> shows cover and reloads.
    await cover.serverHereReady(true, readyCheck);
    expect(loads).toEqual(["http://127.0.0.1:4310/"]);
    expect(cover.covering()).toBe(true);

    // Case 2: cover is down and window stayed on the server's origin -> dispatches recovery event to refetch.
    cover.dispose();
    currentUrl = "http://127.0.0.1:4310/org/abc/home";
    await cover.serverHereReady(true, readyCheck);
    // DougBot's name, and the older one only for a page that didn't take it (doug-0209).
    expect(scripts).toContain(
      "if(window.dispatchEvent(new Event('dougbot:server-recovered',{cancelable:true})))window.dispatchEvent(new Event('agentes:server-recovered'));",
    );
  });
});
