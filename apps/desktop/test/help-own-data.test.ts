import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { serverText } from "@dougbot/i18n";
import { brandText } from "@dougbot/i18n/brand";
import { HELP, type HelpBlock } from "@dougbot/i18n/help";
import type { AppLocale } from "@dougbot/i18n/locale";
import { APP_ID, orgsRoot, RUNNER_FOLDER, SERVER_FOLDER } from "../electron/main/paths";
import { erasedFolder } from "../electron/main/server-folder";
import { desktopStrings } from "../src/i18n";

const REPO = join(import.meta.dir, "..", "..", "..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const lines = (b: HelpBlock): string[] => (typeof b === "string" ? [b] : "list" in b ? b.list : [b.code]);

/** The folders the app keeps, as the code names them: a guide to deleting them names each one exactly. */
const FOLDERS = [".dougbot", ".dougbot-runner", "DougBot erased", "app.dougbot.desktop", "DougBot.plist"];

describe("the help page on starting over and uninstalling", () => {
  test("the folders it names are the ones the code keeps", () => {
    // The server here's folder, the runners' homes, the app's own folder and the login item, as the code names them.
    expect(SERVER_FOLDER).toBe(".dougbot");
    expect(RUNNER_FOLDER).toBe(".dougbot-runner");
    expect(APP_ID).toBe("app.dougbot.desktop");
    expect(erasedFolder("/home/ana", "2026-12-01", () => false)).toBe("/home/ana/DougBot erased 2026-12-01");
    expect(orgsRoot()).toEndWith(`${RUNNER_FOLDER}${sep}orgs`);
    expect(read("apps/desktop/electron/main/local-server.ts")).toContain("serverFolder");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text, written as it is
    expect(read("apps/desktop/electron/main/server-folder.ts")).toContain("`DougBot erased ${date}`");
    expect(read("apps/desktop/electron/main/runners.ts")).toContain("~/.dougbot-runner/orgs/<localId>/");
    // The package keeps the identifier and the product's name: electron-builder's `appId` is the folder's name (the
    // Tauri app's identifier, so a person who updates keeps everything), `productName` the login item's and the app's.
    const builder = Bun.YAML.parse(read("apps/desktop/electron-builder.yml")) as { appId: string; productName: string };
    expect(builder.appId).toBe("app.dougbot.desktop");
    expect(builder.productName).toBe("DougBot");
    // The login item is named after the app (`migrateLoginItem` in autostart.ts), the Mac's LaunchAgent files included.
    expect(read("apps/desktop/electron/main/autostart.ts")).toContain('"LaunchAgents", "DougBot.plist"');
    const selfHosting = read("SELF_HOSTING.md");
    expect(FOLDERS.filter((f) => !selfHosting.includes(f))).toEqual([]);
    expect(selfHosting).toContain(`native.js db dump --data ~/${SERVER_FOLDER} `);
    expect(selfHosting).not.toMatch(/~\/\.dougbot\/app\/.*--data ~\/\.agentes\b/);
    // A terminal install keeps running as its own service after the app quits.
    const trash = selfHosting.slice(selfHosting.indexOf("**The Trash removes nothing.**"));
    expect(trash.slice(0, trash.indexOf("\n- "))).toContain("service uninstall");
  });

  for (const [code, pages] of Object.entries(HELP)) {
    test(`${code}: names the app's own buttons and menus, and every folder`, () => {
      const linesOf = (id: string) =>
        pages["run-on-your-computer"]?.sections.find((s) => s.id === id)?.blocks.flatMap(lines) ?? [];
      const moving = linesOf("moving").join("\n");
      expect(moving).toContain(`native.js db dump --data ~/${SERVER_FOLDER} --out dougbot.sql`);
      expect(moving).toContain("psql -U dougbot -d dougbot -v ON_ERROR_STOP=1 < dougbot.sql");
      expect(moving).toContain("AGENTES_SECRET");
      expect(linesOf("uninstall").join("\n")).not.toMatch(/`\.?agentes(?:-runner)?`|agentes\.chat/i);
      const section = pages["run-on-your-computer"]?.sections.find((s) => s.id === "uninstall");
      // The pages are read under DougBot's name, as the docs show them (`brandText`); so are the app's strings.
      const text = brandText(linesOf("uninstall").join("\n"));
      const d = desktopStrings(code as AppLocale);
      // Erase deletes the agents' homes for that server instead of moving them.
      expect(linesOf("uninstall").find((l) => l.includes(`**${d.server.erase}**`))).toContain("`.dougbot-runner`");
      // Deleting an account belongs with signing in, and restoring it takes the screen's button.
      const restore = `**${serverText(code as AppLocale, "accountDeleting.restore")}**`;
      expect(text).not.toContain(restore);
      expect(linesOf("password").join("\n")).toContain(restore);
      const prefs = d.windowTitle.prefs;
      const names = [
        `**${prefs} › ${d.prefs.nav.servers}**`,
        `**${d.server.erase}**`,
        `**${prefs} › ${d.prefs.nav.general}**`,
        `**${d.prefs.general.launchTitle}**`,
        `**${d.tray.quit}**`,
        `**${d.tray.quitTitle}**`,
        `**${d.tray.quitConfirm}**`,
        ...FOLDERS.map((f) => `\`${f}`),
      ];
      expect({ code, missing: names.filter((n) => !text.includes(n)) }).toEqual({ code, missing: [] });
      // How an erased one comes back: its dated folder renamed to the data folder's own name.
      const paragraphs = section?.blocks.filter((b): b is string => typeof b === "string") ?? [];
      expect(paragraphs.filter((l) => l.includes("`DougBot erased`") && l.includes("`.dougbot`"))).toHaveLength(1);
      // Quitting comes before any deleting.
      const steps = section?.blocks.find((b): b is { list: string[] } => typeof b === "object" && "list" in b);
      expect(steps?.list.findIndex((l) => brandText(l).includes(`**${d.tray.quit}**`))).toBe(1);
      // The menu bar icon can be hidden on a Mac; the app menu's Quit (menus.ts) is always there.
      expect(steps?.list[1]).toContain("⌘Q");
      // Folders whose name starts with a dot are hidden in Finder until shown.
      expect(steps?.list.find((l) => l.includes("`.dougbot`"))).toContain("⇧⌘.");
    });
  }
});
