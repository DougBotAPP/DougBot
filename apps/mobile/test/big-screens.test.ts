import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { FULL, OVER, roomOf, SPREAD } from "../src/features/wide/rooms";
import { sideOf } from "../src/ui/pane-layout";
import { appLayout } from "./app-stack";

const ROOT = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const layout = appLayout();
const screens = [...layout.matchAll(/<Stack\.Screen\s+name="([^"]+)"(?:\s+options=\{([\s\S]*?)\})?\s*\/>/g)].map(
  ([, name, options]) => ({ name: name as string, options: options ?? "" }),
);
const names = new Set(screens.map((s) => s.name));

describe("the room of each page on a big screen (docs/adr/doug-0237-big-screens.md)", () => {
  test("the tables name only screens of the stack", () => {
    for (const name of [...SPREAD, ...FULL, ...OVER])
      expect({ name, there: names.has(name) }).toEqual({ name, there: true });
    for (const name of SPREAD) expect({ name, twice: FULL.has(name) }).toEqual({ name, twice: false });
  });

  test("what opens over the page is every sheet and modal, and nothing else", () => {
    const over = screens.filter((s) => /Sheet\b|formSheet|presentation:/.test(s.options)).map((s) => s.name);
    expect([...OVER].sort()).toEqual(over.sort());
  });

  test("a page nobody named stands in the reading column", () => {
    expect(roomOf("me/account")).toBe("reading");
    expect(roomOf("chat/[channelId]", "card")).toBe("full");
    expect(roomOf("new", "formSheet")).toBe("sheet");
    expect(roomOf("file/[id]", "fullScreenModal")).toBe("window");
  });
});

test("an open iPhone Duo's clock and buttons stay along the top, and a closed one's pages stand left of them", () => {
  const bars = read("modules/doug-fold/ios/DougLevelBars.m");
  expect(bars).toContain("@selector(preferredVerticalBarBehavior)");
  expect(bars).toContain("gLevel ? UIVerticalBarBehaviorDisabled : UIVerticalBarBehaviorAutomatic");
  expect(read("modules/doug-fold/ios/DougFoldModule.swift")).toContain('AsyncFunction("levelBars")');
  expect(read("src/features/wide/WideShell.tsx")).toContain("useLevelBars(!PAD && width > height)");
  // Every page of the app: the stack's own, each tab's.
  expect(layout).toContain('card && route.name !== "(tabs)" ? <ClearSide>{page}</ClearSide> : page');
  expect(read("src/ui/navigation.tsx")).toContain("screenLayout={clearLayout}");
  for (const file of files(join(ROOT, "app/(app)/(tabs)")).filter((f) =>
    /\/[^/]+\/_layout\.tsx$/.test(f.split("(tabs)")[1] ?? ""),
  ))
    expect({
      file: relative(ROOT, file),
      clear: /<TabStack|screenLayout=\{clearLayout\}/.test(readFileSync(file, "utf8")),
    }).toEqual({
      file: relative(ROOT, file),
      clear: true,
    });
});

test("only a phone standing upright with one side taken gives that side up", () => {
  expect(sideOf("phone", 466, 678, 90)).toBe(90);
  expect(sideOf("phone", 390, 844, 0)).toBe(0);
  // Lying, the camera's side is each screen's own to mind, as it always was.
  expect(sideOf("phone", 844, 390, 59)).toBe(0);
  expect(sideOf("duo", 951, 669, 90)).toBe(0);
});

/** What is about the window itself and not about the room of a screen. */
const WINDOW = new Set([
  "app/(app)/(tabs)/_layout.tsx",
  "src/features/auth/HumanCheck.tsx",
  "src/features/auth/WhereChoice.tsx",
  "src/features/chat/CompactSummary.tsx",
  "src/features/chat/PrintReview.tsx",
  "src/features/computer/useSideways.ts",
  "src/features/files/ImageViewer.tsx",
  "src/features/island/NoticeIsland.tsx",
  "src/features/launch/LaunchSplash.tsx",
  "src/features/launch/WorkspaceSwitch.tsx",
  "src/features/wide/WideShell.tsx",
  "src/ui/Sheet.tsx",
  "src/ui/device.ts",
  "src/ui/android/SwipeBackHost.tsx",
  "src/ui/pane.tsx",
  "src/ui/stage/DougStage.tsx",
]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
    f.isDirectory() ? files(join(dir, f.name)) : /\.tsx?$/.test(f.name) ? [join(dir, f.name)] : [],
  );
}

test("a screen lays itself out by its room (`usePane`), never by the window's width or height", () => {
  const offenders = ["src", "app"]
    .flatMap((dir) => files(join(ROOT, dir)))
    .filter((file) => {
      const text = readFileSync(file, "utf8");
      return (
        /Dimensions\.get\("(window|screen)"\)/.test(text) ||
        /\{[^{}]*\b(width|height)\b[^{}]*\}\s*=\s*useWindowDimensions\(\)/.test(text) ||
        /useWindowDimensions\(\)\.(width|height)/.test(text) ||
        /const \w+ = useWindowDimensions\(\)/.test(text)
      );
    })
    .map((file) => relative(ROOT, file));
  expect(offenders.sort()).toEqual([...WINDOW].sort());
});

test("an iPhone Duo turns, and is never held upright: iOS keeps that lock after the unfolding", () => {
  const orientation = read("src/lib/orientation.ts");
  expect(orientation).toContain("DUO ? OrientationLock.DEFAULT : OrientationLock.PORTRAIT_UP");
  expect(orientation).toContain("rest: () => lock(REST)");
});

test("the book's left page keeps no room for a clock that stands over the right one", () => {
  expect(read("src/features/wide/WideShell.tsx")).toContain('topMost={form === "duo" ? BOOK_TOP : undefined}');
});
