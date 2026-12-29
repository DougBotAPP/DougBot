import { describe, expect, test } from "bun:test";
import {
  dropIndex,
  HOME_WIDGETS,
  type HomeWidget,
  homeWidgetsOf,
  localWidgetsOf,
  moveWidget,
  readWidgets,
  toggleWidget,
  widgetPages,
  widgetsShown,
  withLocalWidgets,
} from "../src/features/home/widgets";

/**
 * The home's widgets and the row's paging, as properties (docs/adr/doug-0057-redesign-vidro-celular.md rule 11): the
 * things that broke before — a page that ends half empty, a drag that loses a widget, a stored list that replays an id
 * twice — said as invariants and run over many inputs rather than one example each.
 */

/** A small deterministic generator: the suite has no faker, and a seed keeps a failure reproducible. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const LIST_OF = (seed: number, length: number): HomeWidget[] => {
  const rand = rng(seed);
  const pool = [...HOME_WIDGETS];
  const out: HomeWidget[] = [];
  for (let i = 0; i < length && pool.length > 0; i++) {
    const [picked] = pool.splice(Math.floor(rand() * pool.length), 1);
    if (picked) out.push(picked);
  }
  return out;
};

describe("the row's pages", () => {
  test("invalid page widths fall back to the default and always make progress", () => {
    for (const width of [0, -1, 0.1, 1.5, Number.NaN, Infinity])
      expect(widgetPages(HOME_WIDGETS, width)).toEqual(widgetPages(HOME_WIDGETS));
  });
  test("pages hold at most two widgets, in order, and together are the list again", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const list = LIST_OF(seed, seed % 9);
      const pages = widgetPages(list);
      for (const page of pages) expect(page.length).toBeLessThanOrEqual(2);
      expect(pages.flat()).toEqual(list);
      expect(pages.length).toBe(Math.ceil(list.length / 2));
      // Only the last page can be short: the row never ends on a gap before a full page.
      for (let i = 0; i < pages.length - 1; i++) expect(pages[i]?.length).toBe(2);
    }
  });

  test("no list makes a page it can't index (empty, one, odd)", () => {
    for (const list of [[], ["tasks"], ["tasks", "review"], ["tasks", "review", "portal"]] as HomeWidget[][])
      expect(widgetPages(list).flat()).toEqual(list);
  });
});

describe("putting a widget in or taking it out", () => {
  test("a toggle adds exactly one at the end, or removes exactly one, and takes it out again", () => {
    for (let seed = 1; seed <= 30; seed++) {
      const list = LIST_OF(seed, seed % 6);
      for (const id of HOME_WIDGETS) {
        const once = toggleWidget(list, id);
        if (list.includes(id)) {
          expect(once).toEqual(list.filter((w) => w !== id));
          expect(once).not.toContain(id);
          // Back on: it goes at the end, as a new choice does.
          expect(toggleWidget(once, id)).toEqual([...once, id]);
        } else {
          expect(once).toEqual([...list, id]);
          expect(once.filter((w) => w === id)).toHaveLength(1);
          // And out again is the list it was (the id was not on it).
          expect(toggleWidget(once, id)).toEqual(list);
        }
      }
    }
  });
});

describe("a widget dragged to another place", () => {
  test("it never loses one, never repeats one, and sits where it was asked to", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const list = LIST_OF(seed, 2 + (seed % 6));
      for (const id of list) {
        for (let to = -3; to <= list.length + 3; to++) {
          const moved = moveWidget(list, id, to);
          // Same members, the same count, each once.
          expect([...moved].sort()).toEqual([...list].sort());
          expect(moved).toHaveLength(list.length);
          // Where it lands is clamped into the list, and it is there.
          const at = Math.max(0, Math.min(list.length - 1, to));
          expect(moved[at]).toBe(id);
        }
      }
    }
  });

  test("moving a widget after itself changes nothing", () => {
    const list: HomeWidget[] = ["tasks", "review", "portal"];
    for (let i = 0; i < list.length; i++) expect(moveWidget(list, list[i] as HomeWidget, i)).toEqual(list);
  });
});

describe("where a drag lands (`dropIndex`)", () => {
  test("it stays inside the row for any pull, a zero slot never throws", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const rand = rng(seed);
      const count = 1 + Math.floor(rand() * 8);
      const from = Math.floor(rand() * count);
      const slot = [0, -10, 0.001, 190, 780][Math.floor(rand() * 5)] ?? 190;
      const dx = (rand() - 0.5) * 4000;
      const to = dropIndex(from, dx, slot, count);
      if (!(slot > 0)) expect(to).toBe(from);
      else {
        expect(to).toBeGreaterThanOrEqual(0);
        expect(to).toBeLessThanOrEqual(count - 1);
        expect(Number.isInteger(to)).toBe(true);
      }
    }
  });

  test("a whole slot is a step, a page further is two, and half a slot rounds to the nearest", () => {
    const slot = 200;
    expect(dropIndex(0, 199, slot, 6)).toBe(1);
    expect(dropIndex(0, 99, slot, 6)).toBe(0);
    expect(dropIndex(0, 400, slot, 6)).toBe(2);
    expect(dropIndex(0, -400, slot, 6)).toBe(0);
    expect(dropIndex(5, 400, slot, 6)).toBe(5);
  });
});

describe("what a workspace shows of the row", () => {
  const ALL: ReadonlySet<HomeWidget> = new Set(HOME_WIDGETS);
  const NO_PORTAL: ReadonlySet<HomeWidget> = new Set(HOME_WIDGETS.filter((w) => w !== "portal" && w !== "deliveries"));

  test("a person's own choice shows exactly what can show, in their order", () => {
    for (let seed = 1; seed <= 30; seed++) {
      const list = LIST_OF(seed, seed % 7);
      expect(widgetsShown(list, ALL, false)).toEqual(list);
      expect(widgetsShown(list, NO_PORTAL, false)).toEqual(list.filter((w) => NO_PORTAL.has(w)));
    }
  });

  test("the defaults keep their pages whole where a source is missing", () => {
    // The owner's decision (doug-0057): in a workspace without the portal, "Time agora" takes Alterações' place and
    // the row never ends on half a page.
    const defaults: HomeWidget[] = ["deliveries", "aiUsage", "tasks", "review"];
    const shown = widgetsShown(defaults, NO_PORTAL, true);
    expect(shown).toHaveLength(defaults.length);
    expect(shown.every((w) => NO_PORTAL.has(w))).toBe(true);
    expect(new Set(shown).size).toBe(shown.length);
    expect(widgetPages(shown).at(-1)).toHaveLength(2);
  });

  test("the defaults never grow, never repeat, whatever the workspace has", () => {
    const defaults: HomeWidget[] = ["deliveries", "aiUsage", "tasks", "review", "portal"];
    for (const available of [ALL, NO_PORTAL, new Set<HomeWidget>(), new Set<HomeWidget>(["tasks"])]) {
      const shown = widgetsShown(defaults, available, true);
      expect(shown.length).toBeLessThanOrEqual(defaults.length);
      expect(new Set(shown).size).toBe(shown.length);
      for (const w of shown) expect(available.has(w)).toBe(true);
    }
  });
});

describe("what was stored", () => {
  test("a stored list is read with known ids only, once each, in order; anything else is no choice", () => {
    expect(readWidgets(["tasks", "tasks", "nope", 3, null, "review"])).toEqual(["tasks", "review"]);
    for (const value of [null, undefined, "tasks", 3, {}, { tasks: true }]) expect(readWidgets(value)).toBeNull();
    expect(readWidgets([])).toEqual([]);
  });

  test("the phone's copy per workspace round-trips, and a corrupt one is replaced not thrown", () => {
    const one = withLocalWidgets(null, "org-a", ["tasks"]);
    expect(localWidgetsOf(one, "org-a")).toEqual(["tasks"]);
    expect(localWidgetsOf(one, "org-b")).toBeNull();
    const two = withLocalWidgets(one, "org-b", ["review", "portal"]);
    expect(localWidgetsOf(two, "org-a")).toEqual(["tasks"]);
    expect(localWidgetsOf(two, "org-b")).toEqual(["review", "portal"]);
    // Anything unreadable: the next write starts over, nothing throws.
    for (const junk of ["{", "null", "[]", '"x"', "not json"]) {
      expect(localWidgetsOf(junk, "org-a")).toBeNull();
      expect(localWidgetsOf(withLocalWidgets(junk, "org-a", ["tasks"]), "org-a")).toEqual(["tasks"]);
    }
  });

  test("the person's choice wins on the server first, the phone's next, the defaults last", () => {
    expect(homeWidgetsOf(["review"], ["tasks"], true)).toEqual(["review"]);
    expect(homeWidgetsOf(null, ["tasks"], true)).toEqual(["tasks"]);
    // An empty list is a choice, not "no choice".
    expect(homeWidgetsOf([], ["tasks"], true)).toEqual([]);
    // With no portal, neither the choice nor the defaults reach for it.
    expect(homeWidgetsOf(null, null, false)).not.toContain("portal");
  });
});
