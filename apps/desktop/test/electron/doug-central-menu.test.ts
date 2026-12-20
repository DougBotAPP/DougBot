import { afterEach, describe, expect, test } from "bun:test";
import type { MenuItemConstructorOptions } from "electron";
import { appMenuTemplate, resetMenus, SITE_ACTIONS, setChooser } from "../../electron/main/menus";
import { desktopEn } from "../../src/i18n/keys.en";
import { desktopPtBR } from "../../src/i18n/keys.pt-BR";

/** Doug Central on the Mac's Go menu (docs/adr/doug-0212-doug-central.md, addendum 2026-12-18). */
afterEach(() => resetMenus());

const go = (orgs: ReadonlyArray<readonly [string, string]>, labels: Record<string, string> = desktopPtBR.menu) => {
  const menu = appMenuTemplate(labels, orgs, false).find((m) => m.label === labels.go);
  return (menu?.submenu ?? []) as MenuItemConstructorOptions[];
};

describe("Doug Central on the Go menu", () => {
  test("leads the workspaces once there are two, and opens in the site", () => {
    const chosen: string[] = [];
    setChooser((id) => chosen.push(id));
    const items = go([
      ["a", "Acme"],
      ["b", "Beta"],
    ]);
    const labels = items.map((i) => i.label ?? i.type);
    expect(labels.slice(-4)).toEqual(["separator", "Doug Central", "Acme", "Beta"]);
    const entry = items.find((i) => i.label === "Doug Central");
    entry?.click?.({} as never, undefined, {} as never);
    expect(chosen).toEqual(["app:goDougCentral"]);
    expect(SITE_ACTIONS.some(([action]) => action === "goDougCentral")).toBe(true);
  });

  test("not with one workspace, where there is nothing to gather", () => {
    expect(go([["a", "Acme"]]).some((i) => i.label === "Doug Central")).toBe(false);
  });

  test("named the same in every language", () => {
    expect(desktopEn.menu.goDougCentral).toBe("Doug Central");
    expect(desktopPtBR.menu.goDougCentral).toBe("Doug Central");
  });
});
