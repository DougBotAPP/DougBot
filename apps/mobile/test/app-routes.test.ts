import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { APP, appLayout } from "./app-stack";

/**
 * Every screen of the signed-in app is declared in its stack, where its bar and way back come from: the stack's
 * default shows no bar, so a screen left out opens with its title under the clock and nothing to go back by.
 */

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? (name === "(tabs)" ? [] : files(path)) : [path];
  });

const routes = [
  ...new Set(
    files(APP)
      .map((path) => relative(APP, path))
      .filter((path) => /\.tsx?$/.test(path) && !/(^|\/)[_+]/.test(path))
      .map((path) => path.replace(/(\.(web|ios|android|native))?\.tsx?$/, "")),
  ),
].sort();

/** Each `<Stack.Screen name="…" options={…} />` of the layout: its name and its options as written. */
const declared = new Map(
  [...appLayout().matchAll(/<Stack\.Screen\s+name="([^"]+)"(?:\s+options=\{([\s\S]*?)\})?\s*\/>/g)].map((m) => [
    m[1] as string,
    m[2] ?? "",
  ]),
);

const SRC = join(APP, "../../src");
/** Pushed screens that draw their own bar: where each one's way back is. */
const OWN_BAR: Record<string, [string, RegExp]> = {
  "drive/index": [join(SRC, "features/drive/DriveScreen.tsx"), /onBack=\{back\}/],
  central: [join(SRC, "features/doug-central/DougCentralScreen.tsx"), /onBack=\{back\}/],
  "whatsapp/[account]": [join(SRC, "features/whatsapp/WhatsAppChatsScreen.tsx"), /goBack\("\/whatsapp"\)/],
  "whatsapp/chat": [join(SRC, "features/whatsapp/WhatsAppConversationScreen.tsx"), /goBack\(/],
  "settings/vault": [join(SRC, "features/vault/VaultScreen.tsx"), /onBack=\{back\}/],
  "me/team-server": [join(SRC, "features/me/WorkspacesPages.tsx"), /onBack=\{goBack\}/],
  "me/scan": [join(APP, "../(auth)/scan.tsx"), /router\.back\(\)/],
  "slides-show/[id]": [join(SRC, "features/live-files/slides/ShowScreen.tsx"), /goBack\(\)/],
};
/** No screen of their own: they replace themselves with where they lead. */
const PASSING = ["connectors/oauth", "handoff/[id]", "talk", "link"];

const kindOf = (options: string) => {
  if (/^\s*\w+Sheet\s*$/.test(options)) return "sheet";
  if (/presentation: "(fullScreenModal|transparentModal)"/.test(options)) return "modal";
  if (/\bpushed\b/.test(options) && !/headerShown: false/.test(options)) return "bar";
  return "other";
};

describe("the signed-in app's screens", () => {
  test("every route is declared in the stack, and the stack names no route that isn't there", () => {
    expect(routes.length).toBeGreaterThan(200);
    expect(routes.filter((r) => !declared.has(r))).toEqual([]);
    expect([...declared.keys()].filter((n) => n !== "(tabs)" && !routes.includes(n))).toEqual([]);
  });

  test("a pushed screen has the system's bar and its back, or draws its own with a way back", () => {
    const bare = routes.filter((r) => {
      const kind = kindOf(declared.get(r) ?? "");
      return kind === "other" && !(r in OWN_BAR) && !PASSING.includes(r);
    });
    expect(bare).toEqual([]);
    for (const [name, [file, back]] of Object.entries(OWN_BAR)) {
      expect({ name, back: back.test(readFileSync(file, "utf8")) }).toEqual({ name, back: true });
    }
  });

  test("Agenda, Quem pode editar and a plan key's models open under the bar", () => {
    for (const name of ["calendar", "agent-editors/[id]", "key-for-all/[id]"])
      expect(kindOf(declared.get(name) ?? "")).toBe("bar");
  });
});
