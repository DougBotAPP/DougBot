import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Glob } from "bun";
import { registerCommands } from "../electron/main/commands";
import { capabilityAllows, onlyOf, registeredCommands } from "../electron/main/ipc";
import { registerWindowCommands } from "../electron/main/shell";
import {
  APP_WINDOWS,
  CHANNELS,
  COVER_COMMANDS,
  MAIN_COMMANDS,
  MAIN_LABEL,
  WINDOW_COMMANDS,
} from "../electron/shared/commands";

/**
 * The shell refuses an app command the window's table (electron/shared/commands.ts) doesn't list, some commands refuse
 * other windows themselves, and the call's `.catch` swallows the refusal: the button does nothing. Tests with a fake
 * host never see that, so each window's code is read here for the commands it can reach, and each one has to be
 * listed for that window and answer it.
 */

const SRC = join(import.meta.dir, "../src");
const read = (file: string) => readFileSync(file, "utf8");

beforeAll(() => {
  registerCommands();
  registerWindowCommands({ exit: () => {}, relaunch: () => {} });
});

const allowedIn = (label: string): readonly string[] =>
  label === "main-cover" ? COVER_COMMANDS : (WINDOW_COMMANDS[label as (typeof APP_WINDOWS)[number]] ?? []);
/** The windows a registered command answers, when it checks its caller (the others answer any window its table lists). */
const ANSWERS = { get: (command: string): readonly string[] | undefined => onlyOf(command) ?? undefined };
/** Why the window `label` can't call `command`: its table, or the command itself; nothing when it can. */
const refusal = (label: string, command: string) => {
  if (!allowedIn(label).includes(command)) return "not in its table";
  const answers = ANSWERS.get(command);
  if (answers && !answers.includes(label)) return `answers only ${answers.join(", ")}`;
  return "";
};

const bridge = read(join(SRC, "host/electron.ts"));
/** The host's methods that invoke an app command, and that command. */
const COMMAND = new Map(
  [...bridge.matchAll(/^ {4}(\w+): \([^)]*\) =>\s*invoke(?:<[^>]*>)?\("(\w+)"/gm)].map(
    ([, method = "", command = ""]) => [method, command],
  ),
);

/** The windows' screens (WindowView); main.tsx runs in each of them, the router itself leads to all four. */
const SCREENS: Record<string, string> = {
  popover: "windows/Popover.tsx#Popover",
  welcome: "WindowView.tsx#Welcome",
  prefs: "windows/Prefs.tsx#Prefs",
  notch: "windows/Notch.tsx#Notch",
  pointer: "windows/Pointer.tsx#Pointer",
};
const ROUTER = "WindowView.tsx#WindowView";

/** The windows' bundle, without the in-browser fake (`bun run dev`), the bridge itself, the strings and the cover. */
const FILES = [...new Glob("**/*.{ts,tsx}").scanSync(SRC)].filter(
  (file) => !/^(dev|i18n|cover)\//.test(file) && file !== "host/fake.ts" && file !== "host/electron.ts",
);
const resolve = (from: string, spec: string) => {
  const base = join(dirname(from), spec);
  return [base, `${base}.ts`, `${base}.tsx`].find((file) => FILES.includes(file));
};

/**
 * Every top-level declaration, and each member of a top-level class, as its own text (biome starts each at the
 * line's start, a member two spaces in), with the names its file imports from the others.
 */
interface Unit {
  file: string;
  name: string;
  text: string;
  imports: Map<string, string>;
}
const DECLARATION = /^(?:export )?(?:default )?(?:async )?(function\*?|const|let|class|interface|type|enum) (\w+)/;
const MEMBER = /^ {2}(?:(?:private|protected|public|static|readonly|async|override|get|set) )*(\w+)/;
const units = new Map<string, Unit>();
for (const file of FILES) {
  const source = read(join(SRC, file));
  const imports = new Map<string, string>();
  for (const [, typeOnly, names = "", spec = ""] of source.matchAll(
    /^import\s+(type\s+)?\{([^}]*)\}\s+from\s+"(\.[^"]+)";/gm,
  )) {
    const target = resolve(file, spec);
    if (typeOnly || !target) continue;
    for (const part of names.split(",")) {
      const [, type, name, alias] = /^\s*(type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part) ?? [];
      if (name && !type) imports.set(alias ?? name, `${target}#${name}`);
    }
  }
  if (file !== "main.tsx") {
    for (const [, alias = "", spec = "", name = ""] of source.matchAll(
      /^(?:export\s+)?const\s+(\w+)\s*=\s*lazy\(\(\)\s*=>\s*import\("(\.[^"]+)"\)\.then\(\(\w+\)\s*=>\s*\(\{\s*default:\s*\w+\.(\w+)\s*\}\)\)\);/gm,
    )) {
      const target = resolve(file, spec);
      if (alias && name && target) imports.set(alias, `${target}#${name}`);
    }
  }
  let name = "";
  let inClass = "";
  for (const line of source.replace(/^import\s[^;]*;/gm, "").split("\n")) {
    if (/^\s*(\/\/|\/\*|\*|\{\/\*)/.test(line)) continue;
    const declared = DECLARATION.exec(line);
    const member = inClass ? MEMBER.exec(line) : null;
    if (declared) {
      name = declared[2] ?? "";
      inClass = declared[1] === "class" ? name : "";
    } else if (member) name = `${inClass}.${member[1]}`;
    const key = `${file}#${name}`;
    const unit = units.get(key) ?? { file, name, text: "", imports };
    unit.text += `${line.replace(/\s\/\/\s.*$/, "")}\n`;
    units.set(key, unit);
  }
}
/** A class's members by name: `store.addHome()` may be any class's `addHome`. */
const members = new Map<string, string[]>();
for (const [key, { name }] of units) {
  const member = name.split(".")[1];
  if (member) members.set(member, [...(members.get(member) ?? []), key]);
}
const linked = (unit: Unit) => [
  ...[...unit.text.matchAll(/\b[A-Za-z_]\w*/g)].flatMap(([word]) => [
    word === unit.name ? "" : `${unit.file}#${word}`,
    unit.imports.get(word) ?? "",
  ]),
  ...[...unit.text.matchAll(/\.\s*(\w+)/g)].flatMap(([, name = ""]) => members.get(name) ?? []),
  // A class's name runs its constructor.
  `${unit.file}#${unit.name}.constructor`,
];
const MAIN = [...units.keys()].filter((key) => key.startsWith("main.tsx#"));

/** The app commands a window's code can reach through the host, each with one place that calls it. */
function commandsOf(label: string) {
  const calls = new Map<string, string>();
  const seen = new Set<string>();
  const todo = [SCREENS[label] ?? "", ...MAIN];
  while (todo.length > 0) {
    const key = todo.pop() ?? "";
    const unit = units.get(key);
    if (!unit || seen.has(key) || key === ROUTER) continue;
    seen.add(key);
    todo.push(...linked(unit));
    for (const [, method = ""] of unit.text.matchAll(/\bhost\s*\??\.\s*(\w+)/g)) {
      const command = COMMAND.get(method);
      // main.tsx raises a folder request's notification in the popover only (it checks `host.window`).
      if (command && !(unit.file === "main.tsx" && method === "notify" && label !== "popover")) calls.set(command, key);
    }
  }
  return calls;
}

describe("each window may call every app command its code calls", () => {
  test("the host's methods are read: one command each", () => {
    expect(COMMAND.size).toBeGreaterThan(0);
    expect(COMMAND.size).toBe(bridge.match(/\binvoke(?:<[^>]*>)?\("/g)?.length ?? 0);
  });

  test("the commands that check their caller are read", () => {
    expect(ANSWERS.get("link_take")).toEqual(["welcome"]);
    expect(ANSWERS.get("local_server_status")).toEqual(["welcome", "popover", "prefs", "main-cover"]);
    expect(ANSWERS.get("local_server_install")).toEqual(["welcome"]);
    expect(ANSWERS.get("local_server_erase")).toEqual(["prefs"]);
    expect(ANSWERS.get("site_fetch")).toEqual(["prefs", "welcome"]);
  });

  test("every command a window's table lists is answered by a handler, and every handler is in a table", () => {
    const listed = new Set([...APP_WINDOWS.flatMap((w) => WINDOW_COMMANDS[w]), ...COVER_COMMANDS]);
    const here = new Set(registeredCommands());
    expect([...listed].filter((c) => !here.has(c))).toEqual([]);
    expect([...here].filter((c) => !listed.has(c))).toEqual([]);
  });

  test("the commands that check their caller name the windows they answer, each of them in its table", () => {
    for (const command of registeredCommands()) {
      const only = onlyOf(command);
      if (!only) continue;
      for (const label of only) {
        expect({ command, label, listed: allowedIn(label).includes(command) }).toEqual({
          command,
          label,
          listed: true,
        });
      }
    }
    // What is about one window alone answers that one.
    for (const command of ["cover_retry", "cover_hide", "cover_check_page", "cover_server", "cover_details"]) {
      expect(onlyOf(command)).toEqual(["main-cover"]);
    }
    for (const command of ["notch_reply", "notch_answer", "notch_stop_run", "notch_open", "notch_decide"]) {
      expect(onlyOf(command)).toEqual(["notch"]);
    }
    for (const command of ["this_mac_reply", "this_mac_listening", "app_menu_set"]) {
      expect(onlyOf(command)).toEqual(["popover"]);
    }
    expect(onlyOf("tray_visible")).toEqual(["popover", "prefs"]);
    expect(onlyOf("notify_site_set")).toEqual(["popover", "prefs"]);
    expect(onlyOf("pair_ask")).toEqual(["prefs"]);
  });

  test("a window's table lists only commands the host or the cover can call", () => {
    const called = new Set([...COMMAND.values()]);
    const covers = new Set(
      [...new Glob("cover/*.ts").scanSync(SRC)].flatMap((file) =>
        [...read(join(SRC, file)).matchAll(/\binvoke(?:<.*?>)?\(([^,)]*)/g)].flatMap(([, first = ""]) =>
          [...first.matchAll(/"(\w+)"/g)].map(([, command = ""]) => command),
        ),
      ),
    );
    const unused = APP_WINDOWS.flatMap((w) => WINDOW_COMMANDS[w]).filter((c) => !called.has(c));
    expect(unused).toEqual([]);
    expect(COVER_COMMANDS.filter((c) => !covers.has(c))).toEqual([]);
  });

  test("the cover may call every command its page calls, and the door answers it each of them", () => {
    const called = new Set(
      [...new Glob("cover/*.ts").scanSync(SRC)].flatMap((file) =>
        [...read(join(SRC, file)).matchAll(/\binvoke(?:<.*?>)?\(\s*"(\w+)"/g)].map(([, command = ""]) => command),
      ),
    );
    expect(called.size).toBeGreaterThan(5);
    for (const command of called) {
      const only = onlyOf(command);
      expect({
        command,
        listed: COVER_COMMANDS.includes(command),
        allowed: capabilityAllows("main-cover", command),
      }).toEqual({
        command,
        listed: true,
        allowed: true,
      });
      expect({ command, answers: only === null || only.includes("main-cover") }).toEqual({ command, answers: true });
    }
    // Nothing else a page of the app has is the cover's: it can't quit, open Preferences' tabs or touch the tray.
    for (const command of ["quit_app", "app_reopen", "set_tray_state", "app_menu_set", "pair_ask"]) {
      expect(capabilityAllows("main-cover", command)).toBe(false);
    }
  });

  test("every window with a table has its screen here", () => {
    expect([...APP_WINDOWS].map(String).sort()).toEqual(Object.keys(SCREENS).sort());
    for (const screen of Object.values(SCREENS))
      expect({ screen, found: units.has(screen) }).toEqual({ screen, found: true });
  });

  test("the welcome window still reaches the browser: a paired computer's page on its server", () => {
    expect(commandsOf("welcome").get("open_external")).toBe("windows/Pair.tsx#PairLinkSheet");
  });

  for (const label of Object.keys(SCREENS)) {
    test(label, () => {
      const refused = [...commandsOf(label)]
        .map(([command, from]) => [`${command} (${from})`, refusal(label, command)])
        .filter(([, why]) => why);
      expect(Object.fromEntries(refused)).toEqual({});
    });
  }

  test("the main window's cover", () => {
    const called = [...new Glob("cover/*.ts").scanSync(SRC)].flatMap((file) =>
      [...read(join(SRC, file)).matchAll(/\binvoke(?:<.*?>)?\(([^,)]*)/g)].flatMap(([, first = ""]) =>
        [...first.matchAll(/"(\w+)"/g)].map(([, command = ""]) => command),
      ),
    );
    expect(called.length).toBeGreaterThan(0);
    const refused = called.map((command) => [command, refusal("main-cover", command)]).filter(([, why]) => why);
    expect(Object.fromEntries(refused)).toEqual({});
  });
});

describe("the main window's page, the server's own, may make six calls and no more", () => {
  const SIX = [
    "context_menu",
    "page_ready",
    "plugin:window|close",
    "plugin:window|minimize",
    "plugin:window|toggle_maximize",
    "this_mac",
  ];

  test("MAIN_COMMANDS lists those six, each on a channel of its own that starts with main:", () => {
    expect(Object.keys(MAIN_COMMANDS).sort()).toEqual(SIX);
    const channels = Object.values(MAIN_COMMANDS);
    expect(new Set(channels).size).toBe(6);
    for (const channel of channels) expect(channel).toMatch(/^main:[a-z_]+$/);
    // None is one of the app's own windows' commands, or on their channels.
    for (const command of Object.keys(MAIN_COMMANDS)) {
      expect(APP_WINDOWS.flatMap((w) => WINDOW_COMMANDS[w])).not.toContain(command);
      expect(COVER_COMMANDS).not.toContain(command);
    }
    for (const channel of channels) expect(Object.values(CHANNELS)).not.toContain(channel);
  });

  test("the main process answers exactly those channels, and the main window has no command of the app's table", () => {
    const source = read(join(import.meta.dir, "../electron/main/main-window.ts"));
    const answered = [...source.matchAll(/ipcMain\.handle\("([\w:]+)"/g)].map(([, channel = ""]) => channel).sort();
    expect(answered).toEqual(Object.values(MAIN_COMMANDS).sort());
    for (const command of registeredCommands()) expect(capabilityAllows(MAIN_LABEL, command)).toBe(false);
    // And the app's own channels answer it nothing: the door checks the page's label, the main window has none.
    expect(capabilityAllows(MAIN_LABEL, "this_mac")).toBe(false);
  });

  test("its preload names no channel but those six (and the boot facts it asks once)", () => {
    const preload = read(join(import.meta.dir, "../electron/preload/main-window.ts"));
    expect(preload).not.toMatch(
      /WINDOW_COMMANDS|COVER_COMMANDS|CHANNELS\.invoke|CHANNELS\.coverInvoke|CHANNELS\.event/,
    );
    expect(preload.match(/ipcRenderer\.(\w+)\(/g)?.sort()).toEqual([
      "ipcRenderer.invoke(",
      "ipcRenderer.on(",
      "ipcRenderer.sendSync(",
    ]);
    expect(preload).toContain("MAIN_COMMANDS");
    expect(preload).toContain("CHANNELS.bootInfo");
    expect(preload).toContain("CHANNELS.homeWidgetsChanged");
  });

  test("the cover's preload takes only the cover's commands, on the cover's channel", () => {
    const preload = read(join(import.meta.dir, "../electron/preload/cover.ts"));
    expect(preload).toContain("COVER_COMMANDS.includes(cmd)");
    expect(preload).toContain("CHANNELS.coverInvoke");
    expect(preload).not.toMatch(/WINDOW_COMMANDS|MAIN_COMMANDS|CHANNELS\.invoke\b/);
  });
});
