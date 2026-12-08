import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// The iPhone's own controls where the system has one (docs/adr/doug-0070-native-chrome.md, addendum 2026-12-07):
// the composer's field, its "+" and "···" menus, switches and segmented controls. Android never loads @expo/ui.

const root = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

test("only iPhone files import @expo/ui, and Android's build leaves it out", () => {
  const importers = [...sources(join(root, "src")), ...sources(join(root, "app"))]
    .filter((path) => /from "@expo\/ui/.test(readFileSync(path, "utf8")))
    .map((path) => relative(root, path));
  for (const path of importers) {
    // A file every platform loads may only borrow its types (erased in the build).
    if (path.endsWith(".ios.tsx")) continue;
    const text = readFileSync(join(root, path), "utf8");
    expect(text.match(/^import (?!type )[^;]*from "@expo\/ui[^"]*";/gm) ?? []).toEqual([]);
  }
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.expo.autolinking.android.exclude).toContain("@expo/ui");
});

test("each native piece has a fallback file for Android with the same name", () => {
  for (const name of ["NativeField", "SystemMenu", "SegmentedNative"]) {
    expect(read(`src/ui/${name}.ios.tsx`)).toContain("export");
    expect(read(`src/ui/${name}.tsx`)).toContain("export");
  }
  expect(read("src/ui/NativeField.tsx")).toContain("export const NATIVE_FIELD = false;");
  expect(read("src/ui/SegmentedNative.tsx")).toContain("export const NATIVE_SEGMENTED = false;");
});

test("the composer writes in the system's field and opens the system's menu on iPhone", () => {
  const composer = read("src/ui/Composer.tsx");
  expect(composer).toContain("<NativeField");
  expect(composer).toContain("<SystemMenu");
  expect(composer).toContain("<GlassView");
  const chat = read("src/features/chat/ChatScreen.tsx");
  expect(chat).toContain("plusMenu={plusMenuGroups}");
  expect(chat).toContain("menu: headerMenuOf(optionsMenuGroups)");
  expect(read("src/features/chat/AttachmentStrip.tsx")).toContain("<SystemMenu");
});

test("a switch is the system's own", () => {
  const toggle = read("src/ui/Toggle.tsx");
  expect(toggle).toContain("<Switch");
  expect(toggle).not.toContain("react-native-reanimated");
});

test("a menu's groups become the system's sections, with SF Symbols and states", async () => {
  const { headerMenuOf, menuActions, pickedItem } = await import("../../src/ui/system-menu");
  const run = () => {};
  const groups = [
    {
      key: "media",
      items: [
        { key: "photo", label: "Fotos", icon: "image" as const, onPress: run },
        { key: "files", label: "Arquivos", icon: "file" as const, onPress: run, badge: 2 },
      ],
    },
    { key: "empty", items: [] },
    {
      key: "more",
      items: [
        { key: "pin", label: "Fixar", icon: "pin" as const, onPress: run, checked: true },
        { key: "off", label: "Parado", onPress: run, disabled: true },
        { key: "rm", label: "Apagar", icon: "trash" as const, onPress: run, danger: true },
      ],
    },
  ];
  const actions = menuActions(groups, true);
  // The empty group draws no section; two groups are two inline sections.
  expect(actions.map((a) => a.id)).toEqual(["group:media", "group:more"]);
  const [media, more] = actions;
  expect(media?.subactions?.[0]).toMatchObject({ id: "photo", title: "Fotos", image: "photo.on.rectangle" });
  expect(media?.subactions?.[1]).toMatchObject({ title: "Arquivos (2)", image: "doc" });
  expect(more?.subactions?.[0]).toMatchObject({ state: "on" });
  expect(more?.subactions?.[1]?.attributes).toEqual({ disabled: true, destructive: false });
  expect(more?.subactions?.[2]?.attributes).toEqual({ disabled: false, destructive: true });
  // A single group is the menu itself, and Android's menu has no SF Symbols.
  const single = menuActions([groups[0] as (typeof groups)[0]], false);
  expect(single.map((a) => a.id)).toEqual(["photo", "files"]);
  expect(single[0]).not.toHaveProperty("image");
  // The bar's menu leaves out what can't be picked, and names a symbol for every item.
  const bar = headerMenuOf(groups);
  expect(bar.map((b) => b.label)).toEqual(["Fotos", "Arquivos (2)", "Fixar", "Apagar"]);
  expect(bar.at(-1)).toMatchObject({ sf: "trash", destructive: true });
  expect(pickedItem(groups, "rm")?.label).toBe("Apagar");
  expect(pickedItem(groups, "nope")).toBeUndefined();
});
