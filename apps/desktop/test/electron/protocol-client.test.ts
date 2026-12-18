import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provideApi } from "../../electron/main/api";
import {
  ENTRY_NAME,
  entryText,
  execWord,
  launchCommand,
  registerLinkHandler,
  releaseLegacyLinux,
  releaseLegacyScheme,
  withoutLegacyDefault,
  writeEntry,
} from "../../electron/main/protocol-client";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dougbot-proto-"));
});
afterEach(() => {
  provideApi(null);
  rmSync(root, { recursive: true, force: true });
});

describe("the link handler of a copy no package registered", () => {
  test("quotes a word as the desktop entry spec asks", () => {
    expect(execWord("/home/ana/DougBot.AppImage")).toBe("/home/ana/DougBot.AppImage");
    expect(execWord("/home/ana/My Apps/Doug$Bot.AppImage")).toBe('"/home/ana/My Apps/Doug\\$Bot.AppImage"');
    expect(execWord('a"b`c%d')).toBe('"a\\"b\\`c%%d"');
  });

  test("the launcher takes the link as %U, for DougBot's own scheme only", () => {
    expect(entryText(["/home/ana/DougBot.AppImage"])).toContain("Exec=/home/ana/DougBot.AppImage %U\n");
    const text = entryText(["/home/ana/My Apps/DougBot.AppImage"]);
    expect(text).toContain('Exec="/home/ana/My Apps/DougBot.AppImage" %U\n');
    // The scheme of an earlier version is that app's (docs/adr/doug-0207-dougbot-link-scheme.md).
    expect(text).toContain("MimeType=x-scheme-handler/dougbot;\n");
    expect(text).not.toContain("agenteschat");
  });

  test("what starts the copy: the AppImage file, never its mount; the source's program and folder; else nothing", () => {
    expect(launchCommand({ APPIMAGE: "/home/ana/D.AppImage" }, false, "/tmp/.mount_x/dougbot", "/a")).toEqual([
      "/home/ana/D.AppImage",
    ]);
    expect(launchCommand({}, true, "/x/electron", "/a/b", "linux")).toEqual(["/x/electron", "/a/b"]);
    expect(launchCommand({}, false, "/opt/DougBot/dougbot", "/a", "linux")).toBeNull();
    expect(launchCommand({}, false, "/Applications/DougBot.app/Contents/MacOS/DougBot", "/a", "darwin")).toBeNull();
  });

  test("the installed Windows app registers its own exe: its installer's NSIS never reads `protocols`", () => {
    const exe = "C:\\Users\\Ana\\AppData\\Local\\Programs\\DougBot\\DougBot.exe";
    expect(launchCommand({}, false, exe, "C:\\x", "win32")).toEqual([exe]);
    // From the source on Windows: still the program and the app's folder.
    expect(launchCommand({}, true, "C:\\e\\electron.exe", "/a/b", "win32")).toEqual(["C:\\e\\electron.exe", "/a/b"]);
  });

  test("written once, again when the file moved, never over the .deb's own launcher", () => {
    const disk = {
      read: (p: string) => {
        try {
          return readFileSync(p, "utf8");
        } catch {
          return null;
        }
      },
      write: (p: string, t: string) => {
        require("node:fs").mkdirSync(join(p, ".."), { recursive: true });
        writeFileSync(p, t);
      },
      exists: (p: string) => disk.read(p) !== null,
    };
    const pkg = join(root, "pkg.desktop");
    expect(writeEntry(["/a/D.AppImage"], root, disk, pkg)).toBe(true);
    expect(readFileSync(join(root, "applications", ENTRY_NAME), "utf8")).toContain("Exec=/a/D.AppImage %U");
    expect(writeEntry(["/a/D.AppImage"], root, disk, pkg)).toBe(false);
    expect(writeEntry(["/b/D.AppImage"], root, disk, pkg)).toBe(true);
    writeFileSync(pkg, "");
    expect(writeEntry(["/c/D.AppImage"], root, disk, pkg)).toBe(false);
    expect(readFileSync(join(root, "applications", ENTRY_NAME), "utf8")).toContain("/b/D.AppImage");
  });

  test("packaged macOS reclaims dougbot:// unless already default, and never claims agenteschat://", () => {
    const calls: unknown[][] = [];
    const setAsDefaultProtocolClient = (...args: unknown[]) => {
      calls.push(args);
      return true;
    };
    provideApi({
      app: {
        isDefaultProtocolClient: () => false,
        setAsDefaultProtocolClient,
      } as never,
    });
    registerLinkHandler("darwin", false);
    expect(calls).toEqual([["dougbot"]]);

    calls.length = 0;
    provideApi({
      app: {
        isDefaultProtocolClient: (scheme: string) => scheme === "dougbot",
        setAsDefaultProtocolClient,
      } as never,
    });
    registerLinkHandler("darwin", false);
    expect(calls).toEqual([]);
  });

  test("agenteschat:// is given back where this app still holds it, and only there", () => {
    const removed: unknown[][] = [];
    const app = (holds: boolean) => ({
      isDefaultProtocolClient: (scheme: string) => holds && scheme === "agenteschat",
      removeAsDefaultProtocolClient: (...args: unknown[]) => {
        removed.push(args);
        return true;
      },
    });
    // A Mac, by bundle id: the packaged app passes no program.
    releaseLegacyScheme(app(true), null);
    expect(removed).toEqual([["agenteschat"]]);
    // Windows: the key that names this exe (Electron removes only that one).
    removed.length = 0;
    const exe = "C:\\Users\\Ana\\AppData\\Local\\Programs\\DougBot\\DougBot.exe";
    releaseLegacyScheme(app(true), [exe]);
    expect(removed).toEqual([["agenteschat", exe, []]]);
    // The earlier app's own claim: left alone.
    removed.length = 0;
    releaseLegacyScheme(app(false), [exe]);
    expect(removed).toEqual([]);
    // A system that refuses is never in the way.
    expect(() =>
      releaseLegacyScheme(
        {
          isDefaultProtocolClient: () => {
            throw new Error("no");
          },
        },
        null,
      ),
    ).not.toThrow();
  });

  test("registering on a Mac or Windows also gives back what an earlier version took", () => {
    const removed: unknown[][] = [];
    const set: unknown[][] = [];
    provideApi({
      app: {
        isDefaultProtocolClient: (scheme: string) => scheme === "agenteschat",
        removeAsDefaultProtocolClient: (...args: unknown[]) => {
          removed.push(args);
          return true;
        },
        setAsDefaultProtocolClient: (...args: unknown[]) => {
          set.push(args);
          return true;
        },
      } as never,
    });
    registerLinkHandler("darwin", false);
    expect(removed).toEqual([["agenteschat"]]);
    expect(set).toEqual([["dougbot"]]);
  });

  test("mimeapps.list: this app's launchers leave agenteschat://, anyone else's stay", () => {
    const text = [
      "[Default Applications]",
      "x-scheme-handler/dougbot=dougbot-appimage.desktop",
      "x-scheme-handler/agenteschat=dougbot-appimage.desktop",
      "text/html=firefox.desktop",
      "[Added Associations]",
      "x-scheme-handler/agenteschat=dougbot.desktop;agentes-chat.desktop;",
      "",
    ].join("\n");
    expect(withoutLegacyDefault(text)).toBe(
      [
        "[Default Applications]",
        "x-scheme-handler/dougbot=dougbot-appimage.desktop",
        "text/html=firefox.desktop",
        "[Added Associations]",
        "x-scheme-handler/agenteschat=agentes-chat.desktop;",
        "",
      ].join("\n"),
    );
    // The earlier app's own default, and a file with nothing of ours: untouched.
    expect(
      withoutLegacyDefault("[Default Applications]\nx-scheme-handler/agenteschat=agentes-chat.desktop\n"),
    ).toBeNull();
    expect(withoutLegacyDefault("")).toBeNull();

    const config = join(root, "mimeapps.list");
    writeFileSync(config, text);
    const missing = join(root, "nothing", "mimeapps.list");
    releaseLegacyLinux([config, missing]);
    expect(readFileSync(config, "utf8")).not.toContain("agenteschat=dougbot");
    expect(readFileSync(config, "utf8")).toContain("x-scheme-handler/agenteschat=agentes-chat.desktop;");
  });

  test("the packaged app's builder config registers only dougbot:// with the system", async () => {
    const config = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "..", "..", "electron-builder.yml")).text()) as {
      protocols: { schemes: string[] }[];
      linux: { mimeTypes: string[] };
    };
    expect(config.protocols.flatMap((p) => p.schemes)).toEqual(["dougbot"]);
    expect(config.linux.mimeTypes).toEqual(["x-scheme-handler/dougbot"]);
    // The Windows installer writes only dougbot://, and takes agenteschat:// away only where it opens DougBot.
    const nsis = await Bun.file(join(import.meta.dir, "..", "..", "build", "installer", "installer.nsh")).text();
    expect(nsis).toContain('!insertmacro dougbotSchemeOn "dougbot"');
    expect(nsis).not.toContain('!insertmacro dougbotSchemeOn "agenteschat"');
  });

  test("packaged Linux without AppImage skips Electron protocol registration", () => {
    // Its `mimeapps.list` files are read (to give agenteschat:// back): the test's own, never the machine's.
    const saved = { config: process.env.XDG_CONFIG_HOME, data: process.env.XDG_DATA_HOME };
    process.env.XDG_CONFIG_HOME = join(root, "config");
    process.env.XDG_DATA_HOME = join(root, "data");
    try {
      const calls: unknown[][] = [];
      provideApi({
        app: {
          isDefaultProtocolClient: () => false,
          setAsDefaultProtocolClient: (...args: unknown[]) => {
            calls.push(args);
            return true;
          },
        } as never,
      });
      registerLinkHandler("linux", false);
      expect(calls).toEqual([]);
    } finally {
      if (saved.config === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved.config;
      if (saved.data === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = saved.data;
    }
  });
});
