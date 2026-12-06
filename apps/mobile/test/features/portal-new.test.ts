import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gestaoBoards } from "../../src/features/portal/model";
import { translator } from "./fixtures";

const path = (file: string) => join(import.meta.dir, "../../src/features/portal", file);
const src = (file: string) => readFileSync(path(file), "utf8");

/*
 * The phone's Gestão makes the first client or project, as the web's (docs/adr/doug-0111-project-management-name.md):
 * its empty page once sent people to the web for it.
 */
describe("Gestão on the phone makes a client or a project", () => {
  test("from the title's + and from the page with none yet, for who may give agents work", () => {
    const screen = src("PortalScreen.tsx");
    expect(screen).toContain("const make = changes && overview.data ? () => sheet.open(<NewBoardSheet />) : null;");
    expect(screen).toContain('label: t("portal.newBoard.label"), onPress: make');
    expect(screen).toMatch(/action=\{\s*make \? <Button variant="primary" icon="plus"/);
    expect(screen).toContain('t(changes ? "portal.empty.clientsText" : "portal.empty.clientsViewer")');
    expect(src("words.ts")).not.toContain("on the web, in Project management");
  });

  test("the sheet asks client or project, then the name, and opens the new board", () => {
    expect(existsSync(path("NewBoardSheet.tsx"))).toBe(true);
    const sheet = src("NewBoardSheet.tsx");
    expect(sheet).toContain('choose("client")');
    expect(sheet).toContain('choose("project")');
    expect(sheet).toContain("await make.mutateAsync({ name, as })");
    expect(sheet).toContain("sheet.close(() => openClient(made.client));");
  });

  test("its words are the app's, in the person's language", async () => {
    for (const [language, button, text] of [
      ["pt-BR", "Novo", "Crie o primeiro em Novo."],
      ["en", "New", "Make the first one in New."],
    ] as const) {
      const t = await translator(language);
      expect(t("portal.newBoard.button")).toBe(button);
      expect(t("portal.empty.clientsText")).toBe(text);
      expect(t("portal.empty.clientsViewer")).not.toBe("portal.empty.clientsViewer");
    }
  });
});

describe("a project is no client on the phone", () => {
  const made: Record<string, "client" | "project"> = { cafe: "client", site: "project" };
  const rows = [{ client: "cafe" }, { client: "site" }];
  const boardOf = (client: string) => (made[client] ? { madeAs: made[client] } : undefined);

  test("the Clientes chip counts the clients alone, the projects listed apart", () => {
    const boards = gestaoBoards(rows, boardOf);
    expect(boards.chip).toEqual({ label: "mobile.vidro.board.portal.clients", count: 1 });
    expect(boards.clients).toEqual([{ client: "cafe" }]);
    expect(boards.projects).toEqual([{ client: "site" }]);
    expect(gestaoBoards([{ client: "site" }], boardOf).chip).toEqual({ label: "lab.portal.projects", count: 1 });
    expect(src("PortalScreen.tsx")).toContain("count: boards.chip.count");
  });

  test("Início's Portal widget says both, as the web does", () => {
    const widgets = readFileSync(join(import.meta.dir, "../../src/features/home/WidgetBodies.tsx"), "utf8");
    expect(widgets).toContain("title={portalCountWords(t, clients)}");
  });
});
