import { describe, expect, test } from "bun:test";
import { moveRailPage, RAIL_DEFAULT, RAIL_PAGES, railDefault, railSplit, withRailPage } from "../src/lib/rail-pages";

const pages = (...ids: string[]) => ids.map((id) => ({ id }));
const ids = (list: { id: string }[]) => list.map((p) => p.id);
const all = pages(...RAIL_PAGES);

describe("the rail's pages (doug-0045's addendum of 2026-12-08)", () => {
  test("never chosen: the default on the bar, the rest under …", () => {
    const { bar, more } = railSplit(all, null);
    expect(ids(bar)).toEqual([...RAIL_DEFAULT]);
    expect(ids(more)).toEqual(RAIL_PAGES.filter((id) => !RAIL_DEFAULT.includes(id)));
  });

  test("DEV is everyone's: under … by itself, on the bar after Tarefas with Modo técnico (doug-0217)", () => {
    expect(ids(railSplit(all, null, railDefault(false)).more)[0]).toBe("dev");
    const technical = railDefault(true);
    expect(ids(railSplit(all, null, technical).bar).slice(3, 5)).toEqual(["issues", "dev"]);
    // A person's own choice holds in both.
    expect(ids(railSplit(all, ["dev"], railDefault(false)).bar)).toEqual(["home", "dev"]);
    expect(ids(railSplit(all, ["drive"], technical).more)).toContain("dev");
    // A first change starts from the bar this person was looking at.
    expect(withRailPage(null, "drive", true, technical)).toContain("dev");
    expect(withRailPage(null, "drive", true, railDefault(false))).not.toContain("dev");
  });

  test("Widgets is a workspace tab and follows the saved rail when enabled", () => {
    const available = pages("home", "apps", "widgets");
    expect(ids(railSplit(available, null).bar)).toEqual(["home", "apps", "widgets"]);
    expect(ids(railSplit(available, ["apps"]).more)).toEqual(["widgets"]);
    expect(ids(railSplit(pages("home"), ["widgets"]).bar)).toEqual(["home"]);
  });

  test("chosen: Início first, then the person's order; a page not here waits hidden", () => {
    const { bar, more } = railSplit(pages("home", "review", "whatsapp", "drive", "team"), [
      "drive",
      "whatsapp",
      "gone",
    ]);
    expect(ids(bar)).toEqual(["home", "drive", "whatsapp"]);
    expect(ids(more)).toEqual(["review", "team"]);
  });

  test("Painéis is no page of the rail; one a person had put on it is left out (ADR 0135, 20 December 2026)", () => {
    expect(RAIL_PAGES as readonly string[]).not.toContain("dashboards");
    expect(ids(railSplit(all, ["dashboards", "drive"]).bar)).toEqual(["home", "drive"]);
  });

  test("a page goes on (at the end) and comes off; Início never moves", () => {
    const on = withRailPage(null, "drive", true);
    expect(on).toEqual([...RAIL_DEFAULT.filter((id) => id !== "home"), "drive"]);
    expect(withRailPage(on, "whatsapp", false)).not.toContain("whatsapp");
    expect(withRailPage(["drive"], "home", false)).toEqual(["drive"]);
    expect(railSplit(pages("home", "drive"), []).bar.map((p) => p.id)).toEqual(["home"]);
  });

  test("moves among the pages shown, past one that isn't here", () => {
    const saved = ["issues", "whatsapp", "drive"];
    // WhatsApp isn't here: Arquivos goes up past it, before Tarefas.
    expect(moveRailPage(saved, ["home", "issues", "drive"], "drive", -1)).toEqual(["drive", "issues", "whatsapp"]);
    expect(moveRailPage(saved, ["home", "issues", "drive"], "issues", -1)).toEqual(saved);
    expect(moveRailPage(saved, ["home", "issues", "drive"], "drive", 1)).toEqual(saved);
  });
});
