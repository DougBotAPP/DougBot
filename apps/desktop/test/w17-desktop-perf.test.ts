import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { about as appIconAbout, picture as appIconPicture } from "../electron/main/app-icon";
import { NOTES_MAX, updateOf } from "../electron/main/app-update";
import { RunnerAsks } from "../electron/main/computer-use";
import { linkCode, readLinkInfo } from "../electron/main/deep-link";
import { DISC_RGBA, DISC_SIZE, discPixels } from "../electron/main/dock";
import { takeChars } from "../electron/main/ids";
import { LAUNCHER_NAME_MAX, sanitizeLauncherName } from "../electron/main/local-apps/names";
import {
  addServerWindow,
  allServerWindows,
  currentServerWindow,
  focusedServerWindow,
  noteFocused,
  openServerOrigins,
  resetServerWindows,
  serverWindowForOrigin,
} from "../electron/main/main-ref";
import {
  appConfigDir,
  appDataDir,
  appLogDir,
  configurePaths,
  hostOrgsRoots,
  inspectorBuild,
  isLinux,
  isMac,
  isWindows,
  osName,
  resourcesDir,
  sitePlatform,
} from "../electron/main/paths";
import { withoutLegacyDefault } from "../electron/main/protocol-client";
import {
  DEFAULT_PARTITION,
  partitionFor,
  resetSessions,
  SERVER_PARTITION_PREFIX,
  setIsHereForSessions,
} from "../electron/main/sessions";
import { load, remember, resetWindowState, update, writeGeneration } from "../electron/main/window-state";
import { ControlClient } from "../src/control/client";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let tempDir = "";

afterEach(() => {
  configurePaths(null);
  resetServerWindows();
  resetSessions();
  resetWindowState();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("ControlClient.receive broadcast reply fast-path", () => {
  test("skips JSON.parse for ignored reply lines while handling own, non-canonical, hello, and event lines", async () => {
    const client = new ControlClient({ send: async () => {} }, { idPrefix: "notch" });
    const events: string[] = [];
    client.subscribe((_homeId, msg) => events.push(msg.kind));

    const otherReply = JSON.stringify({
      type: "reply",
      id: "popover-99",
      ok: true,
      data: { payload: "x".repeat(5000) },
    });
    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls += 1;
      return origParse(...args);
    }) as typeof JSON.parse;

    try {
      // With no pending requests, canonical replies return before JSON.parse.
      client.receive("h1", otherReply);
      client.receive("h1", '{"type":"reply","id":"notch-1","ok":true,"data":{}}');
      expect(parseCalls).toBe(0);

      // With an active request, another window's prefix still skips JSON.parse.
      const pending = client.request("h1", { type: "status" });
      client.receive("h1", otherReply);
      expect(parseCalls).toBe(0);

      // Matching prefix parses and resolves the pending request.
      client.receive("h1", JSON.stringify({ type: "reply", id: "notch-1", ok: true, data: { ok: 1 } }));
      expect(parseCalls).toBe(1);
      expect(await pending).toEqual({ ok: 1 } as never);

      // Non-canonical key order still resolves when a request is pending.
      const pending2 = client.request("h1", { type: "status" });
      client.receive("h1", JSON.stringify({ id: "notch-2", type: "reply", ok: true, data: { ok: 2 } }));
      expect(await pending2).toEqual({ ok: 2 } as never);

      // Hello and event lines still emit to subscribers.
      client.receive("h1", JSON.stringify({ type: "hello", control: 1, version: "1.0.0", protocol: 80, home: "/tmp" }));
      client.receive(
        "h1",
        JSON.stringify({ type: "event", event: { kind: "job.finished", jobId: "j1", result: "ok" } }),
      );
      expect(events).toEqual(["hello", "event"]);
    } finally {
      JSON.parse = origParse;
    }
  });

  test("handles prefixes containing JSON-escaped characters", async () => {
    const client = new ControlClient({ send: async () => {} }, { idPrefix: 'win"a\\b' });
    const req = client.request("h1", { type: "status" });
    client.receive("h1", JSON.stringify({ type: "reply", id: 'win"a\\b-1', ok: true, data: { ok: true } }));
    expect(await req).toEqual({ ok: true } as never);
  });
});

describe("paths.ts cached defaults and env invalidation", () => {
  test("env-guarded default dirs react to env mutations and hostOrgsRoots returns a fresh array", () => {
    const roots1 = hostOrgsRoots();
    const copy = [...roots1];
    roots1.push("/mutated");
    expect(hostOrgsRoots()).toEqual(copy);

    if (process.platform === "linux") {
      const savedCfg = process.env.XDG_CONFIG_HOME;
      const savedData = process.env.XDG_DATA_HOME;
      tempDir = mkdtempSync(join(tmpdir(), "dougbot-paths-cache-"));
      try {
        process.env.XDG_CONFIG_HOME = join(tempDir, "cfg1");
        process.env.XDG_DATA_HOME = join(tempDir, "data1");
        expect(appConfigDir()).toBe(join(tempDir, "cfg1", "app.dougbot.desktop"));
        expect(appDataDir()).toBe(join(tempDir, "data1", "app.dougbot.desktop"));
        expect(appLogDir()).toBe(join(tempDir, "data1", "app.dougbot.desktop", "logs"));

        process.env.XDG_CONFIG_HOME = join(tempDir, "cfg2");
        process.env.XDG_DATA_HOME = join(tempDir, "data2");
        expect(appConfigDir()).toBe(join(tempDir, "cfg2", "app.dougbot.desktop"));
        expect(appDataDir()).toBe(join(tempDir, "data2", "app.dougbot.desktop"));
        expect(appLogDir()).toBe(join(tempDir, "data2", "app.dougbot.desktop", "logs"));
      } finally {
        if (savedCfg === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = savedCfg;
        if (savedData === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = savedData;
      }
    }
  });

  test("platform helpers and inspectorBuild respect overrides and env toggle live", () => {
    tempDir = mkdtempSync(join(tmpdir(), "dougbot-inspector-"));
    configurePaths({ home: tempDir, platform: "darwin", env: {}, resources: tempDir });
    expect(isMac()).toBe(true);
    expect(isWindows()).toBe(false);
    expect(isLinux()).toBe(false);
    expect(osName()).toBe("macos");
    expect(sitePlatform()).toBe("mac");
    expect(resourcesDir()).toBe(tempDir);
    expect(inspectorBuild()).toBe(false);

    writeFileSync(join(tempDir, "inspector"), "");
    expect(inspectorBuild()).toBe(true);

    configurePaths(null);
    const saved = process.env.DOUGBOT_INSPECTOR;
    try {
      process.env.DOUGBOT_INSPECTOR = "1";
      expect(inspectorBuild()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.DOUGBOT_INSPECTOR;
      else process.env.DOUGBOT_INSPECTOR = saved;
    }
  });
});

describe("RunnerAsks.take O(1) prefix fast-path", () => {
  test("skips JSON.parse for events, hello, and non-tray replies while consuming tray replies", async () => {
    const written: string[] = [];
    const asks = new RunnerAsks((line) => written.push(line), 5000);
    const origParse = JSON.parse;
    let parseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCalls += 1;
      return origParse(...args);
    }) as typeof JSON.parse;

    try {
      expect(asks.take('{"type":"event","event":{"kind":"activity","text":"tray-1"}}')).toBe(false);
      expect(asks.take('{"type":"hello","version":"1.0.0","protocol":80}')).toBe(false);
      expect(asks.take('{"type":"reply","id":"popover-9","ok":true,"data":{"note":"\\"tray-1\\""}}')).toBe(false);
      expect(parseCalls).toBe(0);

      const p1 = asks.ask({ type: "computerUse.list" });
      expect(asks.take('{"type":"reply","id":"tray-1","ok":true,"data":{"agents":[]}}')).toBe(true);
      expect(await p1).toEqual({ agents: [] });

      // Non-canonical key order still falls back and resolves.
      const p2 = asks.ask({ type: "computerUse.list" });
      expect(asks.take('{"id":"tray-2","type":"reply","ok":true,"data":{"agents":[{"agentId":"a1"}]}}')).toBe(true);
      expect(await p2).toEqual({ agents: [{ agentId: "a1" }] });

      // Late tray reply with no pending waiter is still swallowed (returns true).
      expect(asks.take('{"type":"reply","id":"tray-999","ok":true,"data":{}}')).toBe(true);
    } finally {
      JSON.parse = origParse;
    }
  });
});

describe("app-icon.ts fast PNG prefix and bounded code-point length check", () => {
  test("picture accepts PNG buffers for all 9th-byte bit patterns and rejects non-PNG or malformed base64", () => {
    for (const ninthByte of [0x00, 0x40, 0x80, 0xc0, 0xff]) {
      const buf = Buffer.concat([PNG_SIG, Buffer.from([ninthByte, 0x01, 0x02])]);
      const decoded = appIconPicture(buf.toString("base64"));
      expect(decoded?.equals(buf)).toBe(true);
    }
    expect(appIconPicture(PNG_SIG.toString("base64"))?.equals(PNG_SIG)).toBe(true);
    expect(appIconPicture(Buffer.alloc(200_000, 0x41).toString("base64"))).toBeNull();
    expect(appIconPicture("iVBORw0KGgo")).toBeNull(); // length < 12
    expect(appIconPicture("iVBORw0KGgs=")).toBeNull(); // invalid 11th char
    expect(appIconPicture("iVBORw0KGgo!")).toBeNull(); // invalid base64 char
  });

  test("about validates 80 code points accurately with emojis and unpaired surrogates", () => {
    const base = { orgId: "org_1", id: "agt_1", look: { color: "#C2FB4C" } };
    expect(appIconAbout({ ...base, name: "a".repeat(80) })?.name.length).toBe(80);
    expect(appIconAbout({ ...base, name: "a".repeat(81) })).toBeNull();
    expect(appIconAbout({ ...base, name: "🚀".repeat(80) })?.name).toBe("🚀".repeat(80));
    expect(appIconAbout({ ...base, name: "🚀".repeat(81) })).toBeNull();
    expect(appIconAbout({ ...base, name: `${"a".repeat(79)}\uD83D` })).not.toBeNull();
    expect(appIconAbout({ ...base, name: `${"a".repeat(80)}\uD83D` })).toBeNull();
  });
});

describe("sessions.ts bounded partitionFor cache with live here() check", () => {
  test("caches loopback hash while always invoking here() live", () => {
    const origin = "http://127.0.0.1:4310";
    const first = partitionFor(origin, () => false);
    expect(first.startsWith(SERVER_PARTITION_PREFIX)).toBe(true);
    expect(partitionFor(origin, () => false)).toBe(first);
    // Live `here` override must immediately switch to DEFAULT_PARTITION without stale caching.
    expect(partitionFor(origin, (o) => o === origin)).toBe(DEFAULT_PARTITION);

    setIsHereForSessions((o) => o === origin);
    expect(partitionFor(origin)).toBe(DEFAULT_PARTITION);
    setIsHereForSessions(() => false);
    expect(partitionFor(origin)).toBe(first);

    expect(partitionFor("https://dougbot.app")).toBe(DEFAULT_PARTITION);
    expect(partitionFor("not-a-url")).toBe(DEFAULT_PARTITION);
  });
});

describe("takeChars, app-update, deep-link, and local-apps/names", () => {
  test("takeChars matches Array.from(text).slice(0, max).join('') across surrogates and bounds", () => {
    const samples = [
      "",
      "hello",
      "café naïve",
      "🚀🔥✨🎉".repeat(30),
      "\uD83Dabc",
      "\uDE00xyz",
      "a\uD83D\uDE00b\uD83D",
    ];
    for (const s of samples) {
      for (const max of [0, 1, 2, 3, 5, 10, 64, 1000, Number.POSITIVE_INFINITY, Number.NaN]) {
        const expected = max > 0 ? Array.from(s).slice(0, max).join("") : "";
        expect(takeChars(s, max)).toBe(expected);
      }
    }
  });

  test("updateOf, readLinkInfo, linkCode, and sanitizeLauncherName preserve exact semantics", () => {
    const emojiNotes = "🚀".repeat(NOTES_MAX + 50);
    expect(updateOf("1.2.3", emojiNotes)?.notes).toBe("🚀".repeat(NOTES_MAX));

    const longOrg = "🎉".repeat(120);
    const info = readLinkInfo(
      200,
      JSON.stringify({
        kind: "computer",
        org: { name: longOrg },
        by: { name: "Ada" },
        expiresAt: "2026-12-27T00:00:00Z",
      }),
    );
    expect(info.org).toBe("🎉".repeat(80));
    expect(linkCode("abcd-efgh")).toBe("ABCDEFGH");
    expect(linkCode("-bcd-efgh")).toBeNull();
    expect(linkCode("ab234567")).toBe("AB234567");

    // Reference implementation of sanitizeLauncherName for parity verification
    const refSanitize = (raw: string): string => {
      let clean = Array.from(raw, (ch) => {
        const code = ch.charCodeAt(0);
        return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : ch;
      })
        .join("")
        .replace(/[<>:"/\\|?*]/g, " ")
        .replace(/\.\.+/g, " ")
        .replace(/\.+$/, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!clean || clean === "." || clean === "..") return "DougBot App";
      clean = Array.from(clean).slice(0, LAUNCHER_NAME_MAX).join("").trim().replace(/\.+$/, "");
      if (!clean) return "DougBot App";
      if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(clean)) clean = `${clean} App`;
      return clean;
    };

    for (const input of [
      "CRM Dashboard",
      "Financeiro & Relatórios — 2026",
      "foo.   ",
      "foo   .",
      "foo .   ",
      "   .   ",
      "   ...   ",
      "My 🚀 App: <prod> / v2...\u0000\u001f\u007f\u009f",
      "CON.txt",
      "nul",
      "A".repeat(200),
      "🎉".repeat(80),
      `${"a".repeat(63)}....`,
    ]) {
      expect(sanitizeLauncherName(input)).toBe(refSanitize(input));
    }
  });
});

describe("dock.ts discPixels RGBA and BGRA output", () => {
  test("swaps R and B channels identically between rgba and bgra across badges", () => {
    for (const badge of ["1", "5", "9", "9+", "42"]) {
      const rgba = discPixels(badge, "rgba");
      const bgra = discPixels(badge, "bgra");
      expect(rgba.length).toBe(DISC_SIZE * DISC_SIZE * 4);
      expect(bgra.length).toBe(rgba.length);
      for (let i = 0; i < rgba.length; i += 4) {
        expect(bgra[i]).toBe(rgba[i + 2]);
        expect(bgra[i + 1]).toBe(rgba[i + 1]);
        expect(bgra[i + 2]).toBe(rgba[i]);
        expect(bgra[i + 3]).toBe(rgba[i + 3]);
      }
      // Check disc color at top-center (x=16, y=2)
      const o = (2 * DISC_SIZE + 16) * 4;
      expect([rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]]).toEqual([...DISC_RGBA]);
      expect([bgra[o], bgra[o + 1], bgra[o + 2], bgra[o + 3]]).toEqual([
        DISC_RGBA[2],
        DISC_RGBA[1],
        DISC_RGBA[0],
        DISC_RGBA[3],
      ]);
    }
  });
});

describe("protocol-client.ts withoutLegacyDefault fast-path", () => {
  test("returns null immediately when legacy scheme is absent and edits accurately when present", () => {
    const clean = "[Default Applications]\nx-scheme-handler/dougbot=dougbot.desktop;\ntext/html=firefox.desktop;\n";
    expect(withoutLegacyDefault(clean)).toBeNull();
    const withLegacy = `${clean}x-scheme-handler/agenteschat=dougbot.desktop;other.desktop;\n`;
    expect(withoutLegacyDefault(withLegacy)).toBe(`${clean}x-scheme-handler/agenteschat=other.desktop;\n`);
  });
});

describe("main-ref.ts single-pass Map iteration", () => {
  test("keeps creation order on re-add, skips destroyed windows, and resolves focused/latest/origins", () => {
    const w1 = { gone: false, focused: false, isDestroyed: () => w1.gone, isFocused: () => w1.focused };
    const w2 = { gone: false, focused: false, isDestroyed: () => w2.gone, isFocused: () => w2.focused };
    const w3 = { gone: false, focused: false, isDestroyed: () => w3.gone, isFocused: () => w3.focused };

    addServerWindow({
      window: w1,
      webContentsId: 1,
      label: "main:1",
      serverOrigin: "https://a.example",
      partition: "",
    });
    addServerWindow({
      window: w2,
      webContentsId: 2,
      label: "main:2",
      serverOrigin: "https://b.example",
      partition: "",
    });
    addServerWindow({
      window: w3,
      webContentsId: 3,
      label: "main:3",
      serverOrigin: "https://a.example",
      partition: "",
    });

    expect(allServerWindows().map((e) => e.webContentsId)).toEqual([1, 2, 3]);
    expect(currentServerWindow()?.webContentsId).toBe(3);

    noteFocused(1);
    expect(currentServerWindow()?.webContentsId).toBe(1);
    expect(serverWindowForOrigin("https://a.example")?.webContentsId).toBe(1);

    w2.focused = true;
    expect(focusedServerWindow()?.webContentsId).toBe(2);
    expect(currentServerWindow()?.webContentsId).toBe(2);

    // Re-adding id 1 updates madeAt and moves it to the end of creation order.
    const w1b = { gone: false, focused: false, isDestroyed: () => w1b.gone, isFocused: () => w1b.focused };
    addServerWindow({
      window: w1b,
      webContentsId: 1,
      label: "main:1",
      serverOrigin: "https://c.example",
      partition: "",
    });
    expect(allServerWindows().map((e) => e.webContentsId)).toEqual([2, 3, 1]);
    expect([...openServerOrigins()]).toEqual(["https://b.example", "https://a.example", "https://c.example"]);

    w2.gone = true;
    expect(focusedServerWindow()).toBeNull();
    expect(currentServerWindow()?.webContentsId).toBe(1);
  });
});

describe("window-state.ts structural equality and deep copy", () => {
  test("skips unchanged updates, detects value and LRU order changes, and isolates copies", () => {
    tempDir = mkdtempSync(join(tmpdir(), "dougbot-winstate-"));
    configurePaths({ home: tempDir, platform: "darwin", env: {}, resources: null });

    const frame = (x: number, y: number) => ({
      isFullScreen: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      getPosition: () => [x, y],
      getContentSize: () => [1200, 800],
    });

    remember(frame(10, 20), false, 1, "https://a.example");
    remember(frame(30, 40), false, 2, "https://b.example");
    const genAfterInit = writeGeneration();

    // Exact same frame on the latest server changes neither bounds nor key order: no write.
    remember(frame(30, 40), false, 3, "https://b.example");
    expect(writeGeneration()).toBe(genAfterInit);

    // Same coordinates on an older server bumps LRU key order: must schedule a write.
    remember(frame(10, 20), false, 4, "https://a.example");
    expect(writeGeneration()).toBe(genAfterInit + 1);
    expect(Object.keys(load().byServer ?? {})).toEqual(["https://b.example", "https://a.example"]);

    // No-op update must not bump writeGeneration.
    const genNow = writeGeneration();
    update(() => {});
    expect(writeGeneration()).toBe(genNow);

    // Mutating returned copy from load() must not mutate cached state.
    const snapshot = load();
    if (snapshot.byServer?.["https://a.example"]) snapshot.byServer["https://a.example"].x = 9999;
    expect(load().byServer?.["https://a.example"]?.x).toBe(10);
  });
});
