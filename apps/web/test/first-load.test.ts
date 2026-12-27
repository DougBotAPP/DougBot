import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "../src");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
const SOURCES = files(SRC).map((f) => ({ path: relative(SRC, f), code: readFileSync(f, "utf8") }));
/** The source files that import `name` (a module's file name, by its alias or a relative path). */
const importers = (name: string) =>
  SOURCES.filter((s) => new RegExp(`from "(?:@/[\\w/-]+|\\.{1,2}(?:/[\\w-]+)*)/${name}"`).test(s.code))
    .map((s) => s.path)
    .sort();

test("the computers' screens and the import load with their own pages, never with the app (#1)", () => {
  expect(importers("Machines")).toEqual(["components/devices/DevicePage.tsx", "components/devices/DevicesSection.tsx"]);
  // SettingsPage loads each tab lazily so opening one section never pulls DevicePage, DevicesSection or ImportFlow up front.
  expect(importers("DevicePage")).toEqual([]);
  expect(importers("DevicesSection")).toEqual(["components/devices/DevicePage.tsx"]);
  expect(importers("ImportFlow")).toEqual(["components/new-agent/ImportAgentsDialog.tsx", "pages/NewAgentPage.tsx"]);
  const settingsCode = SOURCES.find((s) => s.path === "pages/SettingsPage.tsx")?.code;
  expect(settingsCode).toContain('import("@/components/devices/DevicePage")');
  expect(settingsCode).toContain('import("@/components/devices/DevicesSection")');
  expect(settingsCode).toContain('import("@/components/ImportFlow")');
  // Over the new agent's dialog, which the app's shell holds: only its `lazy(() => import(…))` reaches the import.
  expect(importers("ImportAgentsDialog")).toEqual([]);
  expect(SOURCES.find((s) => s.path === "components/new-agent/NewAgentDialog.tsx")?.code).toContain(
    'import("./ImportAgentsDialog")',
  );
  // Pages only routes import, which the router splits out of the first load.
  for (const page of ["SettingsPage", "NewAgentPage", "OnboardingPage"])
    for (const by of importers(page)) expect({ page, by }).toEqual({ page, by: expect.stringMatching(/^routes\//) });
});
